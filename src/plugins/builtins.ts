import { spawn } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { ToolContext, ToolDefinition, ToolResult } from "../types.js";
import { ToolRegistry } from "./registry.js";
import type { AppConfig } from "../config.js";
import type { GoogleService } from "../integrations/google.js";
import { registerIntegrationTools } from "./integrations.js";
import { registerProductivityTools } from "./productivity.js";
import { registerMacTools } from "./macos.js";
import { registerVisualComputerTool } from "./visual-computer.js";
import { registerHighImpactTools } from "./high-impact.js";
import { registerCommunicationTools } from "./communications.js";

export function resolveWorkspacePath(candidate: string, root: string) {
  const expanded = candidate === "~" ? os.homedir() : candidate.startsWith("~/") ? path.join(os.homedir(), candidate.slice(2)) : candidate;
  const resolved = path.resolve(root, expanded);
  const relative = path.relative(root, resolved);
  if (!(relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative)))) return undefined;
  return resolved;
}

function insideRoot(candidate: string, root: string) {
  const relative = path.relative(root, resolveWorkspacePath(candidate, root) ?? path.resolve(root, ".."));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function run(command: string, args: string[], timeoutMs = 15_000): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], shell: false });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (chunk) => { if (stdout.length < 40_000) stdout += chunk; });
    child.stderr.on("data", (chunk) => { if (stderr.length < 10_000) stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); resolve({ ok: false, summary: error.message }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const output = stdout.trim();
      resolve({ ok: code === 0 || (command === "rg" && code === 1), summary: output || stderr.trim() || `Exited with code ${code}`, data: output });
    });
  });
}

const searchFiles: ToolDefinition = {
  name: "search_files",
  description: "Search filenames and text inside the configured workspace. Read-only.",
  risk: "read",
  inputSchema: {
    type: "object",
    properties: { query: { type: "string" }, path: { type: "string", default: "." } },
    required: ["query"], additionalProperties: false
  },
  async execute(input, context) {
    const query = String(input.query ?? "").slice(0, 500);
    const target = String(input.path ?? ".");
    if (!query || !insideRoot(target, context.workspaceRoot)) return { ok: false, summary: "Invalid or out-of-workspace search." };
    const resolved = resolveWorkspacePath(target, context.workspaceRoot);
    if (!resolved) return { ok: false, summary: "Path is outside the workspace." };
    return run("rg", ["--line-number", "--smart-case", "--max-count", "40", "--", query, resolved]);
  }
};

const listFiles: ToolDefinition = {
  name: "list_files",
  description: "List files in a folder within the configured workspace. Read-only.",
  risk: "read",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", default: "." } }, additionalProperties: false
  },
  async execute(input, context) {
    const target = String(input.path ?? ".");
    if (!insideRoot(target, context.workspaceRoot)) return { ok: false, summary: "Path is outside the workspace." };
    const full = resolveWorkspacePath(target, context.workspaceRoot);
    if (!full) return { ok: false, summary: "Path is outside the workspace." };
    try {
      const names = (await readdir(full)).slice(0, 100);
      const entries = await Promise.all(names.map(async (name) => ({ name, directory: (await stat(path.join(full, name))).isDirectory() })));
      return { ok: true, summary: `${entries.length} items found`, data: entries };
    } catch (error) { return { ok: false, summary: (error as Error).message }; }
  }
};

const openApp: ToolDefinition = {
  name: "open_application",
  description: "Launch an installed desktop application by name.",
  risk: "external",
  inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
  async execute(input) {
    const name = String(input.name ?? "").replace(/[^\w .+-]/g, "").slice(0, 80);
    if (!name) return { ok: false, summary: "Application name is required." };
    if (process.platform === "darwin") return run("open", ["-a", name]);
    if (process.platform === "win32") return run("powershell.exe", ["-NoProfile", "-Command", "Start-Process", name]);
    return run("gtk-launch", [name]);
  }
};

const openUrl: ToolDefinition = {
  name: "open_web_page",
  description: "Open a public HTTPS web page in the default browser.",
  risk: "external",
  inputSchema: { type: "object", properties: { url: { type: "string", format: "uri" } }, required: ["url"], additionalProperties: false },
  async execute(input) {
    let url: URL;
    try { url = new URL(String(input.url)); } catch { return { ok: false, summary: "Invalid URL." }; }
    if (url.protocol !== "https:") return { ok: false, summary: "Only HTTPS URLs are allowed." };
    if (process.platform === "darwin") return run("open", [url.toString()]);
    if (process.platform === "win32") return run("rundll32", ["url.dll,FileProtocolHandler", url.toString()]);
    return run("xdg-open", [url.toString()]);
  }
};

function appleEscape(value: string) { return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }

const computerAction: ToolDefinition = {
  name: "computer_action",
  description: "On macOS, activate an app, type text, click a screen coordinate, or press a keyboard shortcut. Requires Accessibility permission.",
  risk: "dangerous",
  inputSchema: {
    type: "object", properties: {
      action: { type: "string", enum: ["activate_app", "type_text", "click", "shortcut"] },
      app: { type: "string" }, text: { type: "string" }, x: { type: "number" }, y: { type: "number" },
      key: { type: "string" }, modifiers: { type: "array", items: { type: "string", enum: ["command", "option", "control", "shift"] } }
    }, required: ["action"], additionalProperties: false
  },
  async execute(input) {
    if (process.platform !== "darwin") return { ok: false, summary: "Computer UI control is currently implemented for macOS." };
    let script = "";
    if (input.action === "activate_app") script = `tell application "${appleEscape(String(input.app ?? ""))}" to activate`;
    else if (input.action === "type_text") script = `tell application "System Events" to keystroke "${appleEscape(String(input.text ?? "").slice(0, 2000))}"`;
    else if (input.action === "click") {
      const x = Math.round(Number(input.x)); const y = Math.round(Number(input.y));
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, summary: "Valid click coordinates are required." };
      script = `tell application "System Events" to click at {${x}, ${y}}`;
    } else {
      const allowedKeys = new Set(["return", "tab", "escape", "space", "up", "down", "left", "right", "a", "c", "v", "x", "z"]);
      const key = String(input.key ?? "").toLowerCase();
      if (!allowedKeys.has(key)) return { ok: false, summary: "That shortcut key is not allowed." };
      const map: Record<string, number> = { return: 36, tab: 48, escape: 53, space: 49, up: 126, down: 125, left: 123, right: 124 };
      const modifiers = Array.isArray(input.modifiers) ? input.modifiers.map(String).filter((v) => ["command", "option", "control", "shift"].includes(v)) : [];
      const using = modifiers.length ? ` using {${modifiers.map((v) => `${v} down`).join(", ")}}` : "";
      script = map[key] ? `tell application "System Events" to key code ${map[key]}${using}` : `tell application "System Events" to keystroke "${key}"${using}`;
    }
    if (!script) return { ok: false, summary: "Invalid computer action." };
    return run("osascript", ["-e", script]);
  }
};

type WorkflowStep = { tool: string; input?: Record<string, unknown>; continueOnError?: boolean };
type WorkflowDefinition = { command?: string[]; cwd?: string; timeoutMs?: number; aliases?: string[]; steps?: WorkflowStep[] };

export function normalizeWorkflowName(value: string) { return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); }

function workflowTool(config: AppConfig, registry: ToolRegistry): ToolDefinition {
  return {
    name: "run_workflow",
    description: "Run a predefined owner-controlled command or multi-step semantic workflow from workflows.json, matching natural aliases such as morning setup or evening mode.",
    risk: "dangerous",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
    async execute(input, context) {
      try {
        const workflows = JSON.parse(await readFile(config.workflowsFile, "utf8")) as Record<string, WorkflowDefinition>;
        const requested = normalizeWorkflowName(String(input.name ?? ""));
        const found = Object.entries(workflows).find(([name, value]) => [name, ...(value.aliases ?? [])].some((alias) => normalizeWorkflowName(alias) === requested));
        if (!found) return { ok: false, summary: `Unknown workflow “${String(input.name ?? "")}”.` };
        const [workflowName, workflow] = found;
        if (Array.isArray(workflow.steps)) {
          if (!workflow.steps.length || workflow.steps.length > 12) return { ok: false, summary: "A semantic workflow must contain 1–12 steps." };
          const results: Array<{ tool: string; ok: boolean; summary: string }> = [];
          for (const step of workflow.steps) {
            if (!step || typeof step.tool !== "string" || step.tool === "run_workflow") return { ok: false, summary: "A workflow contains an invalid or recursive step." };
            const tool = registry.get(step.tool); if (!tool) return { ok: false, summary: `Workflow tool ${step.tool} is not installed.` };
            let result: ToolResult;
            try { result = await tool.execute(step.input ?? {}, context); } catch (error) { result = { ok: false, summary: (error as Error).message }; }
            results.push({ tool: step.tool, ok: result.ok, summary: result.summary });
            if (!result.ok && !step.continueOnError) return { ok: false, summary: `${workflowName} stopped at ${step.tool}: ${result.summary}`, data: { steps: results } };
          }
          const completed = results.filter((result) => result.ok).length; const warnings = results.length - completed;
          if (completed === 0) return { ok: false, summary: `${workflowName.replaceAll("_", " ")} could not complete any configured step.`, data: { steps: results } };
          return { ok: true, summary: `${workflowName.replaceAll("_", " ")} finished ${completed} step(s)${warnings ? ` with ${warnings} warning(s)` : ""}.`, data: { steps: results, taskComplete: true } };
        }
        if (!Array.isArray(workflow.command) || workflow.command.length === 0) return { ok: false, summary: "Unknown or invalid workflow." };
        const command = workflow.command;
        const cwd = resolveWorkspacePath(workflow.cwd ?? ".", context.workspaceRoot);
        if (!cwd) return { ok: false, summary: "Workflow cwd is outside the workspace." };
        if (!insideRoot(cwd, context.workspaceRoot)) return { ok: false, summary: "Workflow cwd is outside the workspace." };
        return new Promise((resolve) => {
          const child = spawn(command[0]!, command.slice(1), { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
          let output = ""; let error = "";
          const timer = setTimeout(() => child.kill("SIGTERM"), Math.min(workflow.timeoutMs ?? 30_000, 120_000));
          child.stdout.on("data", (chunk) => { if (output.length < 40_000) output += chunk; });
          child.stderr.on("data", (chunk) => { if (error.length < 10_000) error += chunk; });
          child.on("error", (err) => { clearTimeout(timer); resolve({ ok: false, summary: err.message }); });
          child.on("close", (code) => { clearTimeout(timer); resolve({ ok: code === 0, summary: (output || error || `Exited ${code}`).trim(), data: output.trim() }); });
        });
      } catch (error) { return { ok: false, summary: (error as Error).message }; }
    }
  };
}

export function createRegistry(config?: AppConfig, google?: GoogleService) {
  const registry = new ToolRegistry();
  registry.register(searchFiles);
  registry.register(listFiles);
  registry.register(openApp);
  registry.register(openUrl);
  registry.register(computerAction);
  if (config) registerProductivityTools(registry, config);
  if (config) registerMacTools(registry);
  if (config) registerHighImpactTools(registry, config);
  if (config) registerVisualComputerTool(registry, config);
  if (config) registerCommunicationTools(registry, config);
  if (config && google) registerIntegrationTools(registry, config, google);
  if (config) registry.register(workflowTool(config, registry));
  return registry;
}
