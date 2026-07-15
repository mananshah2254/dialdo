import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Document, HeadingLevel, Packer, Paragraph, TextRun } from "docx";
import { PDFParse } from "pdf-parse";
import { chromium } from "playwright-core";
import type { AppConfig } from "../config.js";
import { hasOpenAI, openAIEndpoint, openAIHeaders, responseText } from "../openai.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../types.js";
import type { ToolRegistry } from "./registry.js";

function within(candidate: string, root: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function resolvePath(raw: unknown, context: ToolContext) {
  const value = String(raw ?? ".");
  const expanded = value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
  const resolved = path.resolve(context.workspaceRoot, expanded);
  if (!within(resolved, context.workspaceRoot)) throw new Error("Path is outside this user's workspace.");
  return resolved;
}

export function normalizeFileName(value: string) {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function logicalFileStem(value: string) {
  // Finder and browsers add these suffixes when saving another copy of the
  // same file. Ignore only unmistakable copy suffixes; ordinary trailing
  // numbers can be meaningful parts of a document name.
  const withoutCopySuffix = value
    .replace(/[\s_-]*\(\d+\)$/i, "")
    .replace(/[\s_-]+copy(?:[\s_-]+\d+)?$/i, "")
    .trim();
  return normalizeFileName(withoutCopySuffix);
}

function editDistance(left: string, right: string) {
  const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    for (let column = 1; column <= right.length; column += 1) {
      current[column] = Math.min((current[column - 1] ?? 0) + 1, (previous[column] ?? 0) + 1, (previous[column - 1] ?? 0) + (left[row - 1] === right[column - 1] ? 0 : 1));
    }
    previous.splice(0, previous.length, ...current);
  }
  return previous[right.length] ?? Math.max(left.length, right.length);
}

function similarity(left: string, right: string) {
  if (!left || !right) return 0;
  return 1 - editDistance(left, right) / Math.max(left.length, right.length);
}

function fileMatchScore(requestedName: string, candidateName: string) {
  const requested = path.parse(requestedName); const candidate = path.parse(candidateName);
  if (requested.ext && requested.ext.toLowerCase() !== candidate.ext.toLowerCase()) return 0;
  const wanted = normalizeFileName(requested.name); const available = normalizeFileName(candidate.name);
  const candidateTokens = candidate.name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(normalizeFileName);
  if (!wanted || !available) return 0;
  if (wanted === available) return 1;
  if (candidateTokens.includes(wanted)) return 0.99;
  if (available.endsWith(wanted) || available.startsWith(wanted)) return 0.97;
  if (wanted.length >= 4 && available.includes(wanted)) return 0.93;
  if (wanted.includes(available)) return 0.88;
  return Math.max(similarity(wanted, available), ...candidateTokens.map((token) => similarity(wanted, token)));
}

export async function resolveClosestFile(requestedFile: string, workspaceRoot: string) {
  if (!within(requestedFile, workspaceRoot)) throw new Error("Path is outside this user's workspace.");
  try { if ((await stat(requestedFile)).isFile()) return { path: requestedFile, matched: false, score: 1 }; } catch { /* resolve a close name below */ }
  const folder = path.dirname(requestedFile); let entries;
  try { entries = await readdir(folder, { withFileTypes: true }); }
  catch { throw new Error(`Folder not found: ${folder}.`); }
  const ranked = entries.filter((entry) => entry.isFile()).map((entry) => ({ name: entry.name, path: path.join(folder, entry.name), normalized: `${logicalFileStem(path.parse(entry.name).name)}:${path.extname(entry.name).toLowerCase()}`, score: fileMatchScore(path.basename(requestedFile), entry.name) }))
    .filter((entry) => entry.score >= (normalizeFileName(path.parse(requestedFile).name).length <= 3 ? 0.66 : 0.72)).sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  if (!ranked.length) throw new Error(`No close match was found for ${path.basename(requestedFile)} in ${path.basename(folder)}.`);
  let top = ranked[0]!; const equivalent = ranked.filter((entry) => entry.normalized === top.normalized && top.score - entry.score < 0.08);
  if (equivalent.length > 1) {
    const dated = await Promise.all(equivalent.map(async (entry) => ({ ...entry, modified: (await stat(entry.path)).mtimeMs })));
    top = dated.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name))[0]!;
  }
  const second = ranked.find((entry) => entry.path !== top.path && entry.normalized !== top.normalized);
  if (second && second.score >= 0.85 && top.score - second.score < 0.08) {
    throw new Error(`Multiple close matches were found for ${path.basename(requestedFile)}: ${ranked.slice(0, 3).map((entry) => entry.name).join(", ")}. Please say more of the filename.`);
  }
  return { path: top.path, matched: true, score: top.score };
}

async function resolveExistingFile(raw: unknown, context: ToolContext) {
  return resolveClosestFile(resolvePath(raw, context), context.workspaceRoot);
}

async function resolveExistingItem(raw: unknown, context: ToolContext) {
  const requested = resolvePath(raw, context);
  try { await stat(requested); return { path: requested, matched: false, score: 1 }; }
  catch { return resolveClosestFile(requested, context.workspaceRoot); }
}

function run(command: string, args: string[], cwd: string, timeoutMs = 30_000): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = ""; let stderr = ""; let settled = false;
    const finish = (result: ToolResult) => { if (!settled) { settled = true; resolve(result); } };
    const timer = setTimeout(() => { child.kill("SIGTERM"); finish({ ok: false, summary: `Command timed out after ${timeoutMs}ms.` }); }, timeoutMs);
    child.stdout.on("data", (chunk) => { if (stdout.length < 60_000) stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { if (stderr.length < 20_000) stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer); finish({ ok: false, summary: error.message }); });
    child.on("close", (code) => { clearTimeout(timer); finish({ ok: code === 0, summary: (stdout || stderr || `Exited ${code}`).trim().slice(0, 12_000), data: { exitCode: code, stdout: stdout.slice(0, 50_000), stderr: stderr.slice(0, 10_000) } }); });
  });
}

async function extractDocument(file: string) {
  if (path.extname(file).toLowerCase() === ".pdf") {
    const parser = new PDFParse({ data: await readFile(file) });
    try { return (await parser.getText()).text; }
    finally { await parser.destroy(); }
  }
  return readFile(file, "utf8");
}

async function newestDocument(folder: string, fileType?: string) {
  const requestedExtension = fileType ? `.${fileType.replace(/^\./, "").toLowerCase()}` : "";
  const entries = await readdir(folder, { withFileTypes: true });
  const files = await Promise.all(entries.filter((entry) => entry.isFile() && [".pdf", ".txt", ".md", ".csv"].includes(path.extname(entry.name).toLowerCase()) && (!requestedExtension || path.extname(entry.name).toLowerCase() === requestedExtension))
    .map(async (entry) => ({ path: path.join(folder, entry.name), modified: (await stat(path.join(folder, entry.name))).mtimeMs })));
  return files.sort((a, b) => b.modified - a.modified)[0]?.path;
}

export async function selectFiles(folder: string, extension: string, count: number, sort: string) {
  const normalizedExtension = extension ? `.${extension.replace(/^\./, "").toLowerCase()}` : "";
  const entries = await readdir(folder, { withFileTypes: true });
  const files = await Promise.all(entries.filter((entry) => entry.isFile() && (!normalizedExtension || path.extname(entry.name).toLowerCase() === normalizedExtension))
    .map(async (entry) => ({ path: path.join(folder, entry.name), modified: (await stat(path.join(folder, entry.name))).mtimeMs, name: entry.name })));
  files.sort(sort === "name" ? (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }) : (a, b) => b.modified - a.modified);
  return files.slice(0, count).map((file) => file.path);
}

type OpenAIUsage = { input_tokens?: number; output_tokens?: number };

function addApiUsage(total: OpenAIUsage, usage?: OpenAIUsage) {
  total.input_tokens = (total.input_tokens ?? 0) + (usage?.input_tokens ?? 0);
  total.output_tokens = (total.output_tokens ?? 0) + (usage?.output_tokens ?? 0);
}

function summaryInstructions(style: string) {
  return style === "three_bullets"
    ? "Summarize the document accurately in exactly three concise bullet points. Prioritize financial figures, risks, and decisions when present. Do not invent facts."
    : `Summarize the document accurately in ${style === "detailed" ? "clear sections with key details" : "plain language under 250 words"}. Do not invent facts.`;
}

async function requestSummary(config: AppConfig, instructions: string, input: string, model?: string) {
  const response = await fetch(openAIEndpoint(config, "responses"), {
    method: "POST", headers: openAIHeaders(config, { "content-type": "application/json" }),
    body: JSON.stringify({ model: model ?? config.openai.model, instructions, input }), signal: AbortSignal.timeout(90_000)
  });
  if (!response.ok) throw new Error(`Summary API failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  const json = await response.json() as { output_text?: string; usage?: OpenAIUsage };
  return { text: responseText(json) || "No summary was generated.", usage: json.usage };
}

async function summarize(config: AppConfig, text: string, fileName: string, style: string, model?: string) {
  if (!hasOpenAI(config)) throw new Error("AI access is required to summarize documents.");
  if (text.trim().length < 20) throw new Error("The document contains no extractable text. A scanned PDF needs OCR before it can be summarized.");
  if (text.length <= 300_000) return requestSummary(config, summaryInstructions(style), `Document: ${fileName}\n\n${text}`, model);
  if (text.length > 2_000_000) throw new Error("The extracted document is too large for the bounded summarizer.");
  const chunkCount = Math.ceil(text.length / 100_000); const chunkSize = Math.ceil(text.length / chunkCount);
  const partials: string[] = []; const usage: OpenAIUsage = {};
  for (let index = 0; index < chunkCount; index += 1) {
    const chunk = text.slice(index * chunkSize, (index + 1) * chunkSize);
    const partial = await requestSummary(config, "Summarize this document section in at most 180 words. Preserve names, numbers, decisions, risks, and conclusions. Do not invent facts.", `Document: ${fileName}\nSection ${index + 1} of ${chunkCount}:\n\n${chunk}`, model);
    partials.push(partial.text); addApiUsage(usage, partial.usage);
  }
  const combined = await requestSummary(config, summaryInstructions(style), `Document: ${fileName}\nThese section summaries cover the full document in order:\n\n${partials.map((part, index) => `Section ${index + 1}:\n${part}`).join("\n\n")}`, model);
  addApiUsage(usage, combined.usage);
  return { text: combined.text, usage };
}

async function uniqueOutputPath(candidate: string) {
  try { await stat(candidate); } catch { return candidate; }
  const parsed = path.parse(candidate);
  for (let index = 2; index <= 999; index += 1) {
    const next = path.join(parsed.dir, `${parsed.name} ${index}${parsed.ext}`);
    try { await stat(next); } catch { return next; }
  }
  throw new Error("Could not choose a new summary filename without overwriting an existing file.");
}

function desktopFolder(context: ToolContext) {
  const desktop = path.join(os.homedir(), "Desktop");
  if (!within(desktop, context.workspaceRoot)) throw new Error("The Desktop is outside this user's allowed workspace. Expand the workspace before using Desktop output.");
  return desktop;
}

function downloadsFolder(context: ToolContext) {
  const downloads = path.join(os.homedir(), "Downloads");
  if (within(downloads, context.workspaceRoot)) return downloads;
  return path.join(context.workspaceRoot, "Downloads");
}

async function downloadToFile(response: Response, destination: string, maxBytes: number) {
  if (!response.body) throw new Error("The download returned no file data.");
  let bytes = 0;
  const limiter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > maxBytes ? new Error("The installer exceeded the one-gigabyte safety limit.") : undefined, chunk);
    }
  });
  await pipeline(
    Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream),
    limiter,
    createWriteStream(destination, { flags: "wx", mode: 0o600 })
  );
  return bytes;
}

type ResearchTable = { title: string; columns: string[]; rows: Array<Array<string | number | null>>; sources: Array<{ title: string; url: string }> };

async function researchTable(config: AppConfig, request: string, maxRows: number, model?: string) {
  if (!hasOpenAI(config)) throw new Error("AI access is required for web research.");
  const response = await fetch(openAIEndpoint(config, "responses"), {
    method: "POST", headers: openAIHeaders(config, { "content-type": "application/json" }),
    body: JSON.stringify({
      model: model ?? config.openai.model,
      tools: [{ type: "web_search" }],
      instructions: `Research current, factual data for a spreadsheet. Return at most ${maxRows} data rows, use compact cell values, include direct source URLs, and never invent missing prices or facts.`,
      input: request,
      text: { format: { type: "json_schema", name: "research_table", strict: true, schema: {
        type: "object", additionalProperties: false,
        properties: {
          title: { type: "string" },
          columns: { type: "array", minItems: 1, maxItems: 10, items: { type: "string" } },
          rows: { type: "array", maxItems: maxRows, items: { type: "array", maxItems: 10, items: { type: ["string", "number", "null"] } } },
          sources: { type: "array", maxItems: 20, items: { type: "object", additionalProperties: false, properties: { title: { type: "string" }, url: { type: "string" } }, required: ["title", "url"] } }
        }, required: ["title", "columns", "rows", "sources"]
      } } }
    }), signal: AbortSignal.timeout(90_000)
  });
  if (!response.ok) throw new Error(`Spreadsheet research failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
  const json = await response.json() as { output_text?: string; usage?: { input_tokens?: number; output_tokens?: number } };
  const table = JSON.parse(responseText(json)) as ResearchTable;
  if (!table.columns?.length || !Array.isArray(table.rows)) throw new Error("Research returned no usable table.");
  table.rows = table.rows.slice(0, maxRows).map((row) => table.columns.map((_, index) => row[index] ?? null));
  table.sources = (table.sources ?? []).filter((source) => /^https:\/\//i.test(source.url)).slice(0, 20);
  return { table, usage: json.usage };
}

async function writeSpreadsheet(file: string, table: ResearchTable) {
  const imported = await import("exceljs"); const ExcelJS = imported.default;
  const workbook = new ExcelJS.Workbook(); workbook.creator = "CallPilot"; workbook.created = new Date();
  const sheet = workbook.addWorksheet("Research", { views: [{ state: "frozen", ySplit: 1 }] });
  sheet.addRow(table.columns); sheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } }; sheet.getRow(1).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF2563EB" } };
  for (const row of table.rows) sheet.addRow(row);
  sheet.columns.forEach((column, index) => { const values = [table.columns[index] ?? "", ...table.rows.map((row) => String(row[index] ?? ""))]; column.width = Math.min(Math.max(...values.map((value) => value.length), 10) + 2, 50); });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: Math.max(sheet.rowCount, 1), column: table.columns.length } };
  const sources = workbook.addWorksheet("Sources"); sources.addRow(["Source", "URL"]); sources.getRow(1).font = { bold: true };
  for (const source of table.sources) sources.addRow([source.title, source.url]); sources.columns = [{ width: 40 }, { width: 90 }];
  await workbook.xlsx.writeFile(file);
}

function xmlEscape(value: string) { return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;"); }

async function appendDocx(file: string, text: string, bullet: boolean) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), "callpilot-docx-")); const unpacked = path.join(temporary, "document");
  const staged = path.join(path.dirname(file), `.callpilot-${path.basename(file)}-${Date.now()}.docx`);
  try {
    await mkdir(unpacked, { recursive: true });
    const extracted = await run("unzip", ["-qq", file, "-d", unpacked], temporary, 20_000); if (!extracted.ok) throw new Error(`Could not open the Word document: ${extracted.summary}`);
    const documentXml = path.join(unpacked, "word", "document.xml"); let xml = await readFile(documentXml, "utf8");
    const content = `${bullet ? "• " : ""}${text}`; const paragraph = `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(content)}</w:t></w:r></w:p>`;
    const insertion = xml.lastIndexOf("<w:sectPr"); const bodyEnd = xml.lastIndexOf("</w:body>"); const index = insertion >= 0 ? insertion : bodyEnd;
    if (index < 0) throw new Error("The Word document structure is invalid.");
    xml = `${xml.slice(0, index)}${paragraph}${xml.slice(index)}`; await writeFile(documentXml, xml);
    const packed = await run("zip", ["-q", "-r", staged, "."], unpacked, 30_000); if (!packed.ok) throw new Error(`Could not save the Word document: ${packed.summary}`);
    await rename(staged, file);
  } finally { await rm(staged, { force: true }); await rm(temporary, { recursive: true, force: true }); }
}

async function writeDocument(file: string, content: string, title?: string) {
  if (path.extname(file).toLowerCase() !== ".docx") {
    await writeFile(file, content, { mode: 0o600 });
    return;
  }
  const children: Paragraph[] = [];
  if (title) children.push(new Paragraph({ text: title, heading: HeadingLevel.TITLE }));
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) { children.push(new Paragraph("")); continue; }
    if (line.startsWith("### ")) children.push(new Paragraph({ text: line.slice(4), heading: HeadingLevel.HEADING_3 }));
    else if (line.startsWith("## ")) children.push(new Paragraph({ text: line.slice(3), heading: HeadingLevel.HEADING_2 }));
    else if (line.startsWith("# ")) children.push(new Paragraph({ text: line.slice(2), heading: HeadingLevel.HEADING_1 }));
    else if (/^[-*] /.test(line)) children.push(new Paragraph({ children: [new TextRun(line.slice(2))], bullet: { level: 0 } }));
    else children.push(new Paragraph({ children: [new TextRun(line)] }));
  }
  await writeFile(file, await Packer.toBuffer(new Document({ sections: [{ children }] })), { mode: 0o600 });
}

async function research(config: AppConfig, request: string, model?: string) {
  if (!hasOpenAI(config)) throw new Error("AI access is required for web research.");
  const response = await fetch(openAIEndpoint(config, "responses"), {
    method: "POST", headers: openAIHeaders(config, { "content-type": "application/json" }),
    body: JSON.stringify({
      model: model ?? config.openai.model,
      tools: [{ type: "web_search" }],
      instructions: "Research the request using current web sources. Be concise and factual. Include useful prices or dates when requested and finish with a Sources section containing direct URLs. Never invent missing information.",
      input: request
    }), signal: AbortSignal.timeout(90_000)
  });
  if (!response.ok) throw new Error(`Web research failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
  const json = await response.json() as { output_text?: string; usage?: { input_tokens?: number; output_tokens?: number } };
  return { text: responseText(json) || "No research result was generated.", usage: json.usage };
}

async function firstYouTubeVideo(config: AppConfig, query: string) {
  const searchUrl = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
  try {
    const response = await fetch(searchUrl, { headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/124 Safari/537.36" }, signal: AbortSignal.timeout(15_000) });
    const html = await response.text();
    const id = html.match(/"videoRenderer":\{"videoId":"([A-Za-z0-9_-]{11})"/)?.[1];
    if (id) return `https://www.youtube.com/watch?v=${id}&autoplay=1`;
  } catch { /* use the browser fallback below */ }
  if (!config.browser.executable) throw new Error("Could not resolve the first YouTube result and CHROME_EXECUTABLE is not configured for fallback discovery.");
  const browser = await chromium.launch({ executablePath: config.browser.executable, headless: true });
  try {
    const page = await browser.newPage(); await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
    const link = page.locator("ytd-video-renderer a#video-title").first(); await link.waitFor({ state: "attached", timeout: 15_000 });
    const href = await link.getAttribute("href"); if (!href) throw new Error("The first YouTube result had no playable URL.");
    const url = new URL(href, "https://www.youtube.com"); url.searchParams.set("autoplay", "1"); return url.toString();
  } finally { await browser.close(); }
}

export function registerProductivityTools(registry: ToolRegistry, config: AppConfig) {
  registry.register({
    name: "download_application_installer", description: "Download a supported application's official macOS installer directly to Downloads without opening tabs or installing it. Currently supports Discord.", risk: "external",
    inputSchema: { type: "object", properties: { application: { type: "string", enum: ["Discord"] } }, required: ["application"], additionalProperties: false },
    async execute(input, context) {
      const application = String(input.application ?? "").trim().toLowerCase();
      if (application !== "discord") return { ok: false, summary: "That application is not in the verified installer catalog." };
      const folder = downloadsFolder(context); await mkdir(folder, { recursive: true });
      const destination = await uniqueOutputPath(path.join(folder, "Discord.dmg"));
      const temporary = path.join(folder, `.callpilot-discord-${Date.now()}-${process.pid}.download`);
      try {
        const response = await fetch("https://discord.com/api/download?platform=osx", { redirect: "follow", signal: AbortSignal.timeout(180_000) });
        if (!response.ok) throw new Error(`Discord's official download returned ${response.status}.`);
        if ((response.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) throw new Error("Discord returned a web page instead of the Mac installer.");
        const declaredSize = Number(response.headers.get("content-length") ?? 0);
        if (declaredSize > 1_000_000_000) throw new Error("The installer exceeded the one-gigabyte safety limit.");
        const bytes = await downloadToFile(response, temporary, 1_000_000_000);
        if (bytes < 1_000_000) throw new Error("The downloaded installer was unexpectedly small and was not kept.");
        await rename(temporary, destination);
        return { ok: true, summary: `Discord for Mac was downloaded to Downloads as ${path.basename(destination)}.`, data: { path: destination, bytes, taskComplete: true } };
      } catch (error) {
        await rm(temporary, { force: true });
        return { ok: false, summary: `Discord could not be downloaded: ${(error as Error).message}` };
      }
    }
  });

  registry.register({
    name: "find_files", description: "Find files or folders recursively by part of their name inside the user's workspace.", risk: "read",
    inputSchema: { type: "object", properties: { query: { type: "string" }, path: { type: "string", default: "." }, type: { type: "string", enum: ["file", "folder", "any"] } }, required: ["query"], additionalProperties: false },
    async execute(input, context) {
      const root = resolvePath(input.path ?? ".", context); const query = String(input.query ?? "").toLowerCase(); const normalizedQuery = normalizeFileName(query); const kind = String(input.type ?? "any");
      const found: string[] = []; const queue = [root];
      while (queue.length && found.length < 100) {
        const folder = queue.shift()!;
        let entries; try { entries = await readdir(folder, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if ([".git", "node_modules", "Library"].includes(entry.name)) continue;
          const full = path.join(folder, entry.name);
          if ((entry.name.toLowerCase().includes(query) || normalizeFileName(entry.name).includes(normalizedQuery)) && (kind === "any" || (kind === "file" && entry.isFile()) || (kind === "folder" && entry.isDirectory()))) found.push(full);
          if (entry.isDirectory() && queue.length < 3000) queue.push(full);
        }
      }
      return { ok: true, summary: `${found.length} matching item(s) found.`, data: found };
    }
  });

  registry.register({
    name: "read_document", description: "Read a text, Markdown, CSV, or PDF document from the user's workspace.", risk: "read",
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false },
    async execute(input, context) {
      const resolved = await resolveExistingFile(input.path, context); const text = await extractDocument(resolved.path);
      return { ok: true, summary: `Read ${path.basename(resolved.path)}${resolved.matched ? `, matched from ${path.basename(String(input.path))}` : ""}.`, data: { path: resolved.path, matched: resolved.matched, text: text.slice(0, 60_000), truncated: text.length > 60_000 } };
    }
  });

  registry.register({
    name: "summarize_document", description: "Read and summarize a specified document, or the newest document of a requested type in a folder; create a non-overwriting text summary on the Desktop by default; and optionally open the source and summary together.", risk: "external",
    inputSchema: { type: "object", properties: {
      source: { type: "string" }, output: { type: "string" }, style: { type: "string", enum: ["short", "three_bullets", "detailed"] },
      fileType: { type: "string", enum: ["pdf", "txt", "md", "csv"] }, avoidOverwrite: { type: "boolean" },
      openSource: { type: "boolean" }, openOutput: { type: "boolean" }
    }, required: ["source"], additionalProperties: false },
    async execute(input, context) {
      let source = resolvePath(input.source, context); let sourceStat;
      try { sourceStat = await stat(source); } catch { source = (await resolveClosestFile(source, context.workspaceRoot)).path; sourceStat = await stat(source); }
      if (sourceStat.isDirectory()) source = await newestDocument(source, input.fileType ? String(input.fileType) : undefined) ?? "";
      if (!source) return { ok: false, summary: `No supported ${input.fileType ? String(input.fileType).toUpperCase() : "document"} was found.` };
      if (input.fileType && path.extname(source).toLowerCase() !== `.${String(input.fileType).toLowerCase()}`) return { ok: false, summary: `The selected file is not a ${String(input.fileType).toUpperCase()}.` };
      const style = String(input.style ?? "short"); const content = await extractDocument(source); const result = await summarize(config, content, path.basename(source), style, context.model);
      let output = input.output ? resolvePath(input.output, context) : path.join(desktopFolder(context), `${path.parse(source).name} summary.txt`);
      if (input.avoidOverwrite !== false) output = await uniqueOutputPath(output);
      await mkdir(path.dirname(output), { recursive: true }); await writeFile(output, `${path.basename(source)} — summary\n\n${result.text}\n`, { mode: 0o600 });
      const targets = [input.openSource ? source : "", input.openOutput ? output : ""].filter(Boolean);
      if (targets.length) {
        if (process.platform !== "darwin") return { ok: false, summary: `The summary was created at ${output}, but opening files is currently supported only on macOS.`, data: { source, output, summaryText: result.text, usage: result.usage, usageModel: context.model ?? config.openai.model } };
        const opened = await run("open", targets, context.workspaceRoot, 20_000);
        if (!opened.ok) return { ok: false, summary: `The summary was created at ${output}, but the requested files could not be opened: ${opened.summary}`, data: { source, output, summaryText: result.text, usage: result.usage, usageModel: context.model ?? config.openai.model } };
      }
      return { ok: true, summary: `Created ${path.basename(output)} with a ${style.replaceAll("_", " ")} summary of ${path.basename(source)}${targets.length ? " and opened both files" : ""}.`, data: { source, output, summaryText: result.text, opened: targets, usage: result.usage, usageModel: context.model ?? config.openai.model, taskComplete: true } };
    }
  });

  registry.register({
    name: "write_text_file", description: "Create or replace a text file inside the user's workspace.", risk: "dangerous",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
    async execute(input, context) { const file = resolvePath(input.path, context); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, String(input.content ?? ""), { mode: 0o600 }); return { ok: true, summary: `Wrote ${file}.` }; }
  });

  registry.register({
    name: "append_text_file", description: "Append text to an existing text or Markdown file without replacing its current contents.", risk: "dangerous",
    inputSchema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" }, bullet: { type: "boolean" } }, required: ["path", "content"], additionalProperties: false },
    async execute(input, context) {
      const resolved = await resolveExistingFile(input.path, context); const prefix = input.bullet ? "- " : "";
      if (![".txt", ".md", ".csv"].includes(path.extname(resolved.path).toLowerCase())) return { ok: false, summary: "Use dictate_to_document for Word files; raw appending could corrupt them." };
      await appendFile(resolved.path, `\n${prefix}${String(input.content ?? "")}\n`, { encoding: "utf8", mode: 0o600 });
      return { ok: true, summary: `Appended the new content to ${path.basename(resolved.path)}${resolved.matched ? `, matched from ${path.basename(String(input.path))}` : ""}.` };
    }
  });

  registry.register({
    name: "dictate_to_document", description: "Fuzzy-find an existing text, Markdown, or Word document, append dictated text without replacing prior content, save it, and leave no app open.", risk: "dangerous",
    inputSchema: { type: "object", properties: { path: { type: "string" }, text: { type: "string" }, bullet: { type: "boolean" } }, required: ["path", "text"], additionalProperties: false },
    async execute(input, context) {
      const resolved = await resolveExistingFile(input.path, context); const extension = path.extname(resolved.path).toLowerCase(); const text = String(input.text ?? "").trim().slice(0, 20_000);
      if (!text) return { ok: false, summary: "No dictated text was provided." };
      if (![".txt", ".md", ".docx"].includes(extension)) return { ok: false, summary: "Dictation supports .txt, .md, and .docx documents." };
      if (extension === ".docx") await appendDocx(resolved.path, text, Boolean(input.bullet));
      else await appendFile(resolved.path, `\n${input.bullet ? "- " : ""}${text}\n`, { encoding: "utf8", mode: 0o600 });
      return { ok: true, summary: `Added the dictation to ${path.basename(resolved.path)}, saved it, and closed cleanly.`, data: { path: resolved.path, matched: resolved.matched, taskComplete: true } };
    }
  });

  registry.register({
    name: "create_document", description: "Create a formatted Word (.docx), Markdown, or text document inside the user's workspace.", risk: "dangerous",
    inputSchema: { type: "object", properties: { path: { type: "string" }, title: { type: "string" }, content: { type: "string" } }, required: ["path", "content"], additionalProperties: false },
    async execute(input, context) {
      const file = resolvePath(input.path, context); const extension = path.extname(file).toLowerCase();
      if (![".docx", ".md", ".txt"].includes(extension)) return { ok: false, summary: "Document path must end in .docx, .md, or .txt." };
      await mkdir(path.dirname(file), { recursive: true }); await writeDocument(file, String(input.content), input.title ? String(input.title) : undefined);
      return { ok: true, summary: `Created ${file}.`, data: { path: file } };
    }
  });

  registry.register({
    name: "research_to_document", description: "Research a current topic on the web and save a sourced report as a Word, Markdown, or text document.", risk: "external",
    inputSchema: { type: "object", properties: { request: { type: "string" }, output: { type: "string" }, title: { type: "string" } }, required: ["request", "output"], additionalProperties: false },
    async execute(input, context) {
      const output = resolvePath(input.output, context); const extension = path.extname(output).toLowerCase();
      if (![".docx", ".md", ".txt"].includes(extension)) return { ok: false, summary: "Research output must end in .docx, .md, or .txt." };
      const result = await research(config, String(input.request).slice(0, 4000), context.model);
      await mkdir(path.dirname(output), { recursive: true }); await writeDocument(output, result.text, input.title ? String(input.title) : undefined);
      return { ok: true, summary: `Research complete and saved to ${output}.`, data: { output, usage: result.usage, usageModel: context.model ?? config.openai.model } };
    }
  });

  registry.register({
    name: "research_to_spreadsheet", description: "Research current facts and pricing on the web, then create a clean sourced Excel .xlsx spreadsheet in the user's workspace.", risk: "external",
    inputSchema: { type: "object", properties: { request: { type: "string" }, output: { type: "string" }, maxRows: { type: "number" } }, required: ["request", "output"], additionalProperties: false },
    async execute(input, context) {
      const output = resolvePath(input.output, context); if (path.extname(output).toLowerCase() !== ".xlsx") return { ok: false, summary: "Spreadsheet output must end in .xlsx." };
      const maxRows = Math.min(Math.max(Math.round(Number(input.maxRows) || 10), 1), 50);
      const result = await researchTable(config, String(input.request ?? "").slice(0, 4000), maxRows, context.model);
      await mkdir(path.dirname(output), { recursive: true }); await writeSpreadsheet(output, result.table);
      return { ok: true, summary: `Created ${path.basename(output)} with ${result.table.rows.length} researched row(s) and a Sources sheet.`, data: { output, rows: result.table.rows.length, sources: result.table.sources.length, usage: result.usage, usageModel: context.model ?? config.openai.model, taskComplete: true } };
    }
  });

  registry.register({
    name: "file_operation", description: "Copy, move, create a folder, or move a file to the Trash inside the user's workspace.", risk: "dangerous",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["copy", "move", "mkdir", "trash"] }, source: { type: "string" }, destination: { type: "string" } }, required: ["action", "source"], additionalProperties: false },
    async execute(input, context) {
      const action = String(input.action); const source = resolvePath(input.source, context);
      if (action === "mkdir") { await mkdir(source, { recursive: true }); return { ok: true, summary: `Created ${source}.` }; }
      if (action === "trash") { const destination = path.join(os.homedir(), ".Trash", `${path.basename(source)}-${Date.now()}`); await rename(source, destination); return { ok: true, summary: `Moved ${path.basename(source)} to Trash.` }; }
      const destination = resolvePath(input.destination, context); await mkdir(path.dirname(destination), { recursive: true });
      if (action === "copy") await copyFile(source, destination); else await rename(source, destination);
      return { ok: true, summary: `${action === "copy" ? "Copied" : "Moved"} ${source} to ${destination}.` };
    }
  });

  registry.register({
    name: "open_files", description: "Open a requested number of files of one type from a folder in one macOS operation. Use for requests like 'open three PDFs from Downloads'; do not guess filenames or open files one-by-one.", risk: "external",
    inputSchema: { type: "object", properties: { folder: { type: "string" }, extension: { type: "string" }, count: { type: "number" }, sort: { type: "string", enum: ["newest", "name"] }, application: { type: "string" } }, required: ["folder", "extension", "count"], additionalProperties: false },
    async execute(input, context) {
      const folder = resolvePath(input.folder, context); const folderStat = await stat(folder);
      if (!folderStat.isDirectory()) return { ok: false, summary: `${folder} is not a folder.` };
      const count = Math.min(Math.max(Math.round(Number(input.count) || 1), 1), 20);
      const files = await selectFiles(folder, String(input.extension ?? ""), count, String(input.sort ?? "newest"));
      if (!files.length) return { ok: false, summary: `No ${String(input.extension || "matching").toUpperCase()} files were found in ${folder}.` };
      const args = input.application ? ["-a", String(input.application), ...files] : files;
      const result = await run("open", args, context.workspaceRoot, 20_000);
      if (!result.ok) return result;
      const requested = files.length === count ? `${files.length}` : `only ${files.length} of the requested ${count}`;
      return { ok: true, summary: `Opened ${requested} ${String(input.extension).toUpperCase()} file${files.length === 1 ? "" : "s"} from ${path.basename(folder)}.`, data: { files, taskComplete: true } };
    }
  });

  registry.register({
    name: "open_item", description: "Open a local file, folder, application, or HTTPS URL in a chosen macOS application.", risk: "external",
    inputSchema: { type: "object", properties: { target: { type: "string" }, application: { type: "string" } }, required: ["target"], additionalProperties: false },
    async execute(input, context) {
      const raw = String(input.target); const resolved = /^https:\/\//i.test(raw) ? undefined : await resolveExistingItem(raw, context); const target = resolved?.path ?? raw;
      const args = input.application ? ["-a", String(input.application), target] : [target]; const result = await run("open", args, context.workspaceRoot, 15_000);
      if (!result.ok) return result;
      return { ok: true, summary: `Opened ${path.basename(target)}${resolved?.matched ? `, matched from ${path.basename(raw)}` : ""}.`, data: { target, matched: resolved?.matched ?? false } };
    }
  });

  registry.register({
    name: "play_youtube", description: "Search YouTube, resolve the first normal video result without opening search tabs, and open exactly that one video in Chrome with autoplay requested.", risk: "external",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
    async execute(input, context) {
      const query = String(input.query ?? "").trim().slice(0, 500); if (!query) return { ok: false, summary: "A YouTube search query is required." };
      const url = await firstYouTubeVideo(config, query); const result = await run("open", ["-a", "Google Chrome", url], context.workspaceRoot, 15_000);
      return result.ok ? { ok: true, summary: `Opened exactly one tab and started the first YouTube result for ${query}.`, data: { url } } : result;
    }
  });

  registry.register({
    name: "web_search", description: "Open a web, YouTube, Google, or Maps search in Chrome. YouTube searches can open the results ready to play.", risk: "external",
    inputSchema: { type: "object", properties: { query: { type: "string" }, service: { type: "string", enum: ["google", "youtube", "maps"] } }, required: ["query", "service"], additionalProperties: false },
    async execute(input, context) {
      const query = encodeURIComponent(String(input.query)); const service = String(input.service);
      const url = service === "youtube" ? `https://www.youtube.com/results?search_query=${query}` : service === "maps" ? `https://www.google.com/maps/search/${query}` : `https://www.google.com/search?q=${query}`;
      const result = await run("open", ["-a", "Google Chrome", url], context.workspaceRoot, 15_000); return result.ok ? { ok: true, summary: `Opened ${service} results for ${String(input.query)} in Chrome.`, data: { url } } : result;
    }
  });

  registry.register({
    name: "run_shortcut", description: "Run an installed macOS Shortcut by its exact name.", risk: "dangerous",
    inputSchema: { type: "object", properties: { name: { type: "string" }, input: { type: "string" } }, required: ["name"], additionalProperties: false },
    async execute(input, context) { const args = ["run", String(input.name)]; if (input.input) args.push("--input-path", resolvePath(input.input, context)); return run("shortcuts", args, context.workspaceRoot, 120_000); }
  });

  registry.register({
    name: "run_command", description: "Run a user-level command directly with an argument array and no shell. Use only when no safer semantic tool fits.", risk: "dangerous",
    inputSchema: { type: "object", properties: { command: { type: "string" }, arguments: { type: "array", items: { type: "string" } }, cwd: { type: "string" }, timeoutMs: { type: "number" } }, required: ["command"], additionalProperties: false },
    async execute(input, context) {
      const command = String(input.command); const blocked = new Set(["sudo", "su", "doas", "dd", "diskutil", "shutdown", "reboot"]);
      if (blocked.has(path.basename(command))) return { ok: false, summary: `${path.basename(command)} is blocked from remote voice execution.` };
      const cwd = resolvePath(input.cwd ?? ".", context); const args = Array.isArray(input.arguments) ? input.arguments.map(String).slice(0, 100) : [];
      return run(command, args, cwd, Math.min(Math.max(Number(input.timeoutMs) || 30_000, 1000), 120_000));
    }
  });
}
