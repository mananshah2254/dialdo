import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { createRegistry } from "../src/plugins/builtins.js";
import { resolveWorkspacePath } from "../src/plugins/builtins.js";
import { normalizeFileName, resolveClosestFile, selectFiles } from "../src/plugins/productivity.js";
import type { ToolContext } from "../src/types.js";

const created: string[] = [];
const execFileAsync = promisify(execFile);
afterEach(async () => { vi.unstubAllGlobals(); await Promise.all(created.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "callpilot-tools-")); created.push(root);
  const context: ToolContext = { caller: "+13125550101", taskId: "test", userId: "test", workspaceRoot: root, model: "gpt-5.4-nano" };
  return { root, context, tools: createRegistry({ ...config, workspaceRoot: root }) };
}

describe("productivity tools", () => {
  it("finds files and reads text within the workspace", async () => {
    const { root, context, tools } = await fixture(); await writeFile(path.join(root, "Q3 Budget notes.txt"), "forecast notes");
    const found = await tools.get("find_files")!.execute({ query: "q3 budget", path: ".", type: "file" }, context);
    expect(found.ok).toBe(true); expect(JSON.stringify(found.data)).toContain("Q3 Budget notes.txt");
    const read = await tools.get("read_document")!.execute({ path: "Q3 Budget notes.txt" }, context);
    expect(read.ok).toBe(true); expect(JSON.stringify(read.data)).toContain("forecast notes");
  });

  it("downloads the official Discord installer once and keeps it in Downloads", async () => {
    const { root, context, tools } = await fixture();
    const payload = new Uint8Array(1_000_001); payload.set([68, 77, 71]);
    const fetchMock = vi.fn(async () => new Response(payload, { status: 200, headers: { "content-type": "application/x-apple-diskimage", "content-length": String(payload.byteLength) } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await tools.get("download_application_installer")!.execute({ application: "Discord" }, context);
    expect(result.ok).toBe(true); expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(await readFile(path.join(root, "Downloads", "Discord.dmg"))).toHaveLength(payload.byteLength);
    expect((result.data as { taskComplete?: boolean }).taskComplete).toBe(true);
  });

  it("appends without replacing existing content", async () => {
    const { root, context, tools } = await fixture(); const file = path.join(root, "ideas.md"); await writeFile(file, "# Ideas\n");
    const result = await tools.get("append_text_file")!.execute({ path: "ideas.md", content: "Voice controlled computer agent", bullet: true }, context);
    expect(result.ok).toBe(true); expect(await readFile(file, "utf8")).toContain("- Voice controlled computer agent");
  });

  it("creates a real Word document", async () => {
    const { root, context, tools } = await fixture(); const result = await tools.get("create_document")!.execute({ path: "research.docx", title: "Research", content: "# Findings\n- One\n- Two" }, context);
    expect(result.ok).toBe(true); expect((await readFile(path.join(root, "research.docx"))).subarray(0, 2).toString()).toBe("PK");
  });

  it("creates a new summary file without overwriting an existing summary", async () => {
    const { root, context, tools } = await fixture();
    await writeFile(path.join(root, "report.txt"), "This report contains enough source material for an accurate short summary.");
    await writeFile(path.join(root, "report summary.txt"), "keep this existing summary");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ output_text: "A concise new summary.", usage: { input_tokens: 20, output_tokens: 5 } }), { status: 200, headers: { "content-type": "application/json" } })));
    const result = await tools.get("summarize_document")!.execute({ source: "report.txt", output: "report summary.txt", style: "short", avoidOverwrite: true }, context);
    expect(result.ok).toBe(true); expect((result.data as { taskComplete?: boolean }).taskComplete).toBe(true);
    expect(await readFile(path.join(root, "report summary.txt"), "utf8")).toBe("keep this existing summary");
    expect(await readFile(path.join(root, "report summary 2.txt"), "utf8")).toContain("A concise new summary.");
  });

  it("appends dictation to a fuzzy-matched Word file without corrupting it", async () => {
    const { root, context, tools } = await fixture(); const file = path.join(root, "Manan App Ideas.docx");
    await tools.get("create_document")!.execute({ path: file, title: "Ideas", content: "Existing idea" }, context);
    const result = await tools.get("dictate_to_document")!.execute({ path: "App_Ideas.docx", text: "Voice controlled computer agent", bullet: true }, context);
    expect(result.ok).toBe(true); expect((await readFile(file)).subarray(0, 2).toString()).toBe("PK");
    const { stdout } = await execFileAsync("unzip", ["-p", file, "word/document.xml"]); expect(stdout).toContain("Voice controlled computer agent"); expect(stdout).toContain("Existing idea");
  });

  it("blocks privilege escalation commands", async () => {
    const { context, tools } = await fixture(); const result = await tools.get("run_command")!.execute({ command: "sudo", arguments: ["id"] }, context);
    expect(result.ok).toBe(false); expect(result.summary).toContain("blocked");
  });
  it("selects a requested file count in one deterministic pass", async () => {
    const { root } = await fixture();
    for (let index = 0; index < 5; index += 1) {
      const file = path.join(root, `${index}.pdf`); await writeFile(file, "%PDF-test"); await utimes(file, index + 1, index + 1);
    }
    const selected = await selectFiles(root, "pdf", 3, "newest");
    expect(selected.map((file) => path.basename(file))).toEqual(["4.pdf", "3.pdf", "2.pdf"]);
  });
  it("expands home-relative paths without allowing workspace escape", () => {
    expect(resolveWorkspacePath("~/Downloads", os.homedir())).toBe(path.join(os.homedir(), "Downloads"));
    expect(resolveWorkspacePath("~/Downloads", os.tmpdir())).toBeUndefined();
  });
  it("resolves a unique prefixed filename instead of inventing a missing path", async () => {
    const { root, context, tools } = await fixture(); await writeFile(path.join(root, "Manan_Ead.txt"), "matched content");
    const result = await tools.get("read_document")!.execute({ path: "Ead.txt" }, context);
    expect(result.ok).toBe(true); expect(result.summary).toContain("Manan_Ead.txt"); expect(JSON.stringify(result.data)).toContain("matched content");
    expect(normalizeFileName("Manan E.A.D." )).toBe("mananead");
  });
  it("handles one-character transcription errors when the match is unique", async () => {
    const { root } = await fixture(); await writeFile(path.join(root, "Manan_Ead.pdf"), "%PDF-test");
    const result = await resolveClosestFile(path.join(root, "Ed.pdf"), root);
    expect(path.basename(result.path)).toBe("Manan_Ead.pdf"); expect(result.matched).toBe(true);
  });
  it("refuses equally strong filename matches instead of guessing", async () => {
    const { root } = await fixture(); await writeFile(path.join(root, "Manan_Ead.pdf"), "%PDF-test"); await writeFile(path.join(root, "Alice_Ead.pdf"), "%PDF-test");
    await expect(resolveClosestFile(path.join(root, "Ead.pdf"), root)).rejects.toThrow("Multiple close matches");
  });
  it("asks when an extensionless spoken name matches different document types", async () => {
    const { root } = await fixture(); await writeFile(path.join(root, "App Ideas.txt"), "text"); await writeFile(path.join(root, "App Ideas.docx"), "word");
    await expect(resolveClosestFile(path.join(root, "App Ideas"), root)).rejects.toThrow("Multiple close matches");
  });
  it("chooses the newest separator-only duplicate", async () => {
    const { root } = await fixture(); const older = path.join(root, "Manan EAD.pdf"); const newer = path.join(root, "Manan_EAD.pdf");
    await writeFile(older, "%PDF-old"); await writeFile(newer, "%PDF-new"); await utimes(older, 1, 1); await utimes(newer, 2, 2);
    const result = await resolveClosestFile(path.join(root, "Ead.pdf"), root);
    expect(result.path).toBe(newer);
  });
  it("treats Finder copy suffixes as the same logical file and chooses the newest", async () => {
    const { root } = await fixture();
    const original = path.join(root, "Manan EAD.pdf"); const numberedCopy = path.join(root, "Manan EAD (2).pdf"); const namedCopy = path.join(root, "Manan_EAD copy 3.pdf");
    await writeFile(original, "%PDF-original"); await writeFile(numberedCopy, "%PDF-numbered"); await writeFile(namedCopy, "%PDF-copy");
    await utimes(original, 1, 1); await utimes(numberedCopy, 2, 2); await utimes(namedCopy, 3, 3);
    const result = await resolveClosestFile(path.join(root, "Ead.pdf"), root);
    expect(result.path).toBe(namedCopy);
  });
});
