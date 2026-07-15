import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import twilio from "twilio";
import { publishImageArtifact } from "../artifacts.js";
import type { AppConfig } from "../config.js";
import { hasOpenAI, openAIEndpoint, openAIHeaders, responseText } from "../openai.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../types.js";
import type { ToolRegistry } from "./registry.js";
import { sendManagedSms } from "../managed-api.js";

const execFileAsync = promisify(execFile);

function appleEscape(value: string) { return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, " "); }

async function appleScript(script: string, timeout = 15_000) {
  return execFileAsync("osascript", ["-e", script], { timeout });
}

export function isBrowserHistoryFile(name: string) {
  return /^(?:History|Archived History|Visited Links)(?:-(?:journal|wal|shm))?$|^History\.db(?:-(?:wal|shm|lock))?$|^HistoryIndex\.sk$/i.test(name);
}

async function removeBrowserHistory() {
  const library = path.join(os.homedir(), "Library");
  const roots = [
    path.join(library, "Application Support", "Google", "Chrome"),
    path.join(library, "Application Support", "Microsoft Edge"),
    path.join(library, "Application Support", "BraveSoftware", "Brave-Browser"),
    path.join(library, "Application Support", "Arc", "User Data"),
    path.join(library, "Application Support", "com.operasoftware.Opera"),
    path.join(library, "Safari")
  ];
  const removed: string[] = [];
  const visit = async (folder: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries; try { entries = await readdir(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isFile() && isBrowserHistoryFile(entry.name)) { await rm(full, { force: true }); removed.push(full); }
      else if (entry.isDirectory()) await visit(full, depth + 1);
    }
  };
  for (const root of roots) await visit(root, 0);
  return removed;
}

async function visibleApplications() {
  const script = `tell application "System Events"
set appNames to name of every application process whose visible is true and background only is false
set AppleScript's text item delimiters to linefeed
return appNames as text
end tell`;
  const { stdout } = await appleScript(script);
  return stdout.split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
}

async function emergencyLockdown(): Promise<ToolResult> {
  if (process.platform !== "darwin") return { ok: false, summary: "Emergency lockdown currently requires macOS." };
  const errors: string[] = []; let closed = 0; let cleared = 0;
  try {
    const excluded = new Set(["Finder", "loginwindow", "CallPilot"]);
    for (const application of await visibleApplications()) {
      if (excluded.has(application)) continue;
      try { await appleScript(`tell application "${appleEscape(application)}" to quit`, 5_000); closed += 1; }
      catch { errors.push(`${application} did not quit cleanly`); }
    }
    await new Promise((resolve) => setTimeout(resolve, 750));
    try { cleared = (await removeBrowserHistory()).length; } catch { errors.push("some browser history could not be cleared"); }
  } catch (error) { errors.push((error as Error).message); }
  try { await appleScript('tell application "System Events" to keystroke "q" using {command down, control down}'); }
  catch (error) { return { ok: false, summary: `The Mac could not be locked: ${(error as Error).message}` }; }
  return {
    ok: true,
    summary: `Locked the Mac after asking ${closed} app(s) to quit and clearing ${cleared} browser-history file(s)${errors.length ? `; ${errors.join("; ")}` : ""}.`,
    data: { applicationsClosed: closed, historyFilesCleared: cleared, warnings: errors, taskComplete: true }
  };
}

type StatusDecision = { state: "complete" | "running" | "uncertain"; confidence: number; explanation: string };

async function classifyStatus(config: AppConfig, description: string, screenshot: Buffer, processEvidence: string) {
  if (!hasOpenAI(config)) return { decision: { state: "uncertain", confidence: 0, explanation: "Vision is not configured." } as StatusDecision, usage: undefined };
  const response = await fetch(openAIEndpoint(config, "responses"), {
    method: "POST", headers: openAIHeaders(config, { "content-type": "application/json" }),
    body: JSON.stringify({
      model: config.openai.computerModel,
      instructions: `Determine whether the requested render, export, or download is visibly complete. Be conservative. Mark complete only when the screen explicitly shows completion, 100%, or a finished output with no active progress. An open app or absent process is not proof. Mark running for visible progress. Otherwise mark uncertain.`,
      input: [{ role: "user", content: [
        { type: "input_text", text: `Task to inspect: ${description}\nRelevant local process evidence (advisory only):\n${processEvidence.slice(0, 6000) || "None"}` },
        { type: "input_image", image_url: `data:image/png;base64,${screenshot.toString("base64")}`, detail: "low" }
      ] }],
      text: { format: { type: "json_schema", name: "task_status", strict: true, schema: {
        type: "object", additionalProperties: false,
        properties: { state: { type: "string", enum: ["complete", "running", "uncertain"] }, confidence: { type: "number", minimum: 0, maximum: 1 }, explanation: { type: "string" } },
        required: ["state", "confidence", "explanation"]
      } } }
    }), signal: AbortSignal.timeout(45_000)
  });
  if (!response.ok) throw new Error(`Status inspection failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
  const json = await response.json() as { output_text?: string; usage?: { input_tokens?: number; output_tokens?: number } };
  return { decision: JSON.parse(responseText(json) || "{}") as StatusDecision, usage: json.usage };
}

async function processEvidence(description: string) {
  const terms = description.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length >= 4);
  const common = ["ffmpeg", "blender", "handbrake", "compressor", "premiere", "encoder", "resolve", "final cut", "steam", "curl", "wget", "aria2"];
  try {
    const { stdout } = await execFileAsync("ps", ["-axo", "pid=,etime=,command="], { timeout: 5_000 });
    return stdout.split(/\r?\n/).filter((line) => [...common, ...terms].some((term) => line.toLowerCase().includes(term)) && !line.includes("callpilot")).slice(0, 30).join("\n");
  } catch { return ""; }
}

async function sendText(config: AppConfig, context: ToolContext, body: string, mediaUrl?: string) {
  if (config.controlPlane.url) return sendManagedSms(config, { to: context.caller, body: body.slice(0, 1500), ...(mediaUrl ? { mediaUrl } : {}) });
  if (!config.twilio.accountSid || !config.twilio.authToken || !context.agentNumber) throw new Error("Twilio SMS/MMS is not configured for this user.");
  const message: { from: string; to: string; body: string; mediaUrl?: string[] } = { from: context.agentNumber, to: context.caller, body: body.slice(0, 1500) };
  if (mediaUrl) message.mediaUrl = [mediaUrl];
  await twilio(config.twilio.accountSid, config.twilio.authToken).messages.create(message);
}

async function inspectConditionalTask(config: AppConfig, input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  if (process.platform !== "darwin") return { ok: false, summary: "Task status inspection currently requires macOS." };
  const description = String(input.description ?? "the active task").trim().slice(0, 1000);
  const application = String(input.application ?? "").trim().slice(0, 100);
  if (application) await appleScript(`tell application "${appleEscape(application)}" to activate`).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 500));
  const folder = path.join(os.tmpdir(), "callpilot-status"); const screenshot = path.join(folder, `${process.pid}-${Date.now()}.png`); await mkdir(folder, { recursive: true });
  try {
    await execFileAsync("screencapture", ["-x", screenshot], { timeout: 15_000 });
    await execFileAsync("sips", ["-Z", "1440", screenshot], { timeout: 15_000 });
    const classified = await classifyStatus(config, description, await readFile(screenshot), await processEvidence(description)); const decision = classified.decision;
    const safelyComplete = decision.state === "complete" && decision.confidence >= 0.9;
    if (safelyComplete && String(input.ifComplete ?? "notify") === "shutdown") {
      await appleScript('tell application "System Events" to shut down');
      return { ok: true, summary: `The task was visibly complete, so shutdown was started.`, data: { ...decision, taskComplete: true, usage: classified.usage, usageModel: config.openai.computerModel } };
    }
    if (safelyComplete) {
      await sendText(config, context, `CallPilot: ${description} appears complete. ${decision.explanation}`);
      return { ok: true, summary: "The task was visibly complete, and I texted you.", data: { ...decision, taskComplete: true, usage: classified.usage, usageModel: config.openai.computerModel } };
    }
    const mediaUrl = await publishImageArtifact(config, screenshot);
    await sendText(config, context, `CallPilot: ${description} is ${decision.state}. ${decision.explanation}`, mediaUrl);
    return { ok: true, summary: `The task was ${decision.state}; I texted you a current screenshot instead of shutting down.`, data: { ...decision, mediaUrl, taskComplete: true, usage: classified.usage, usageModel: config.openai.computerModel } };
  } finally { await rm(screenshot, { force: true }); }
}

export function registerHighImpactTools(registry: ToolRegistry, config: AppConfig) {
  const lockdown: ToolDefinition = {
    name: "emergency_lockdown",
    description: "Atomically handle an emergency privacy request: ask all visible apps to quit, remove Chrome/Safari/Edge/Brave/Arc/Opera history databases, and lock the Mac even if a prior step warns.",
    risk: "dangerous", inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async execute() { return emergencyLockdown(); }
  };
  const conditional: ToolDefinition = {
    name: "check_task_status",
    description: "Conservatively inspect a render/export/download using a screenshot. If visibly complete at high confidence, notify or shut down as requested; otherwise MMS the caller a screenshot and never shut down.",
    risk: "dangerous",
    inputSchema: { type: "object", properties: { description: { type: "string" }, application: { type: "string" }, ifComplete: { type: "string", enum: ["shutdown", "notify"] } }, required: ["description", "ifComplete"], additionalProperties: false },
    async execute(input, context) { return inspectConditionalTask(config, input, context); }
  };
  registry.register(lockdown); registry.register(conditional);
}
