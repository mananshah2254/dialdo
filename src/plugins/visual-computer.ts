import { execFile } from "node:child_process";
import { mkdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config.js";
import { reasoningRequest } from "../models.js";
import { hasOpenAI, openAIEndpoint, openAIHeaders, responseText } from "../openai.js";
import type { ToolContext, ToolDefinition, ToolResult } from "../types.js";
import { ToolRegistry } from "./registry.js";

const execFileAsync = promisify(execFile);

function appleEscape(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

async function runAppleScript(script: string) {
  return execFileAsync("osascript", ["-e", script], { timeout: 15_000 });
}

async function desktopSize() {
  try {
    const { stdout } = await runAppleScript('tell application "Finder" to get bounds of window of desktop');
    const values = stdout.split(/,\s*/).map(Number);
    if (values.length === 4 && values.every(Number.isFinite)) return { width: values[2]! - values[0]!, height: values[3]! - values[1]! };
  } catch { /* use a conservative fallback */ }
  return { width: 1440, height: 900 };
}

type VisualDecision = {
  action: "click" | "type" | "shortcut" | "scroll" | "wait" | "done";
  outcome: "in_progress" | "completed" | "blocked" | "needs_clarification";
  x: number | null;
  y: number | null;
  text: string | null;
  key: string | null;
  modifiers: string[] | null;
  reason: string;
  summary: string | null;
};

async function chooseAction(config: AppConfig, goal: string, screenshot: Buffer, history: string[]) {
  const response = await fetch(openAIEndpoint(config, "responses"), {
    method: "POST",
    headers: openAIHeaders(config, { "content-type": "application/json" }),
    body: JSON.stringify({
      model: config.openai.computerModel,
      ...reasoningRequest(config.openai.computerModel, "visual"),
      instructions: `You are operating the currently visible macOS desktop to complete one fixed user-authorized goal.
Return one action only. Coordinates are normalized 0–1000 across the screenshot.
Prefer keyboard navigation when reliable. Stop when complete or when blocked by login, password, CAPTCHA, payment, permission prompt, security settings, destructive action, or material ambiguity.
An entertainment profile chooser is not material ambiguity. Choose the highlighted/recent profile, otherwise the first visible non-Kids profile, and continue.
For a requested latest episode, use the newest available season and highest-numbered or explicitly latest episode without asking the caller.
Never enter credentials, approve permissions, change security settings, purchase anything, delete data, shut down, or expand the goal.
Use outcome=in_progress for every actionable step. Use action=done and outcome=completed only when the requested result is visibly present.
Use action=done with outcome=blocked or needs_clarification and a concise summary when continuing is unsafe or genuinely ambiguous.`,
      input: [{ role: "user", content: [
        { type: "input_text", text: `Goal: ${goal}\nRecent actions:\n${history.slice(-8).join("\n") || "None"}\nInspect the screenshot and choose the next action.` },
        { type: "input_image", image_url: `data:image/png;base64,${screenshot.toString("base64")}`, detail: "high" }
      ] }],
      max_output_tokens: config.openai.computerModel === "gpt-6-astra" ? 2200 : 500,
      text: { format: { type: "json_schema", name: "desktop_action", strict: true, schema: {
        type: "object", additionalProperties: false,
        properties: {
          action: { type: "string", enum: ["click", "type", "shortcut", "scroll", "wait", "done"] },
          outcome: { type: "string", enum: ["in_progress", "completed", "blocked", "needs_clarification"] },
          x: { type: ["number", "null"], minimum: 0, maximum: 1000 },
          y: { type: ["number", "null"], minimum: 0, maximum: 1000 },
          text: { type: ["string", "null"] }, key: { type: ["string", "null"] },
          modifiers: { type: ["array", "null"], items: { type: "string", enum: ["command", "option", "control", "shift"] } },
          reason: { type: "string" }, summary: { type: ["string", "null"] }
        }, required: ["action", "outcome", "x", "y", "text", "key", "modifiers", "reason", "summary"]
      } } }
    }), signal: AbortSignal.timeout(45_000)
  });
  if (!response.ok) throw new Error(`Visual control model failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
  const json = await response.json() as { output_text?: string; status?: string; usage?: { input_tokens?: number; output_tokens?: number } };
  if (json.status === "incomplete") throw new Error("Visual control response was incomplete; no click was executed.");
  return { decision: JSON.parse(responseText(json) || "{}") as VisualDecision, usage: json.usage };
}

type CompletionCheck = {
  status: "complete" | "incomplete" | "blocked";
  evidence: string;
  summary: string;
};

async function verifyCompletion(config: AppConfig, goal: string, screenshot: Buffer, history: string[]) {
  const response = await fetch(openAIEndpoint(config, "responses"), {
    method: "POST",
    headers: openAIHeaders(config, { "content-type": "application/json" }),
    body: JSON.stringify({
      model: config.openai.computerModel,
      ...reasoningRequest(config.openai.computerModel, "verify"),
      instructions: `Independently verify whether a fixed desktop task is complete from the latest screenshot and action history.
Be conservative. Complete requires visible evidence that the requested outcome exists, not merely that a button was clicked.
An ordinary entertainment profile chooser is incomplete, not blocked. Use blocked for login, PIN, parental controls, CAPTCHA, payment, permission, security, destructive, or genuinely unresolved ambiguity screens. Otherwise use incomplete.`,
      input: [{ role: "user", content: [
        { type: "input_text", text: `Goal: ${goal}\nActions taken:\n${history.slice(-10).join("\n") || "None"}\nVerify the current visible outcome.` },
        { type: "input_image", image_url: `data:image/png;base64,${screenshot.toString("base64")}`, detail: "low" }
      ] }],
      max_output_tokens: config.openai.computerModel === "gpt-6-astra" ? 1200 : 400,
      text: { format: { type: "json_schema", name: "completion_check", strict: true, schema: {
        type: "object", additionalProperties: false,
        properties: {
          status: { type: "string", enum: ["complete", "incomplete", "blocked"] },
          evidence: { type: "string" }, summary: { type: "string" }
        }, required: ["status", "evidence", "summary"]
      } } }
    }), signal: AbortSignal.timeout(45_000)
  });
  if (!response.ok) throw new Error(`Visual verification failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
  const json = await response.json() as { output_text?: string; status?: string; usage?: { input_tokens?: number; output_tokens?: number } };
  if (json.status === "incomplete") throw new Error("Visual verification response was incomplete.");
  return { check: JSON.parse(responseText(json) || "{}") as CompletionCheck, usage: json.usage };
}

export function visualActionFingerprint(decision: Pick<VisualDecision, "action" | "x" | "y" | "text" | "key" | "modifiers">) {
  if (decision.action === "click") return `click:${Math.round(Number(decision.x) / 20)}:${Math.round(Number(decision.y) / 20)}`;
  if (decision.action === "type") return `type:${String(decision.text ?? "").slice(0, 200)}`;
  if (decision.action === "shortcut") return `shortcut:${[...(decision.modifiers ?? [])].sort().join("+")}:${String(decision.key ?? "")}`;
  return `${decision.action}:${String(decision.key ?? "")}`;
}

async function perform(decision: VisualDecision, width: number, height: number) {
  if (decision.action === "click") {
    if (decision.x === null || decision.y === null) throw new Error("The visual model did not provide click coordinates.");
    const x = Math.round(decision.x / 1000 * width); const y = Math.round(decision.y / 1000 * height);
    await runAppleScript(`tell application "System Events" to click at {${x}, ${y}}`);
    return `clicked ${x},${y}`;
  }
  if (decision.action === "type") {
    const text = String(decision.text ?? "").slice(0, 4000);
    await runAppleScript(`tell application "System Events" to keystroke "${appleEscape(text)}"`);
    return `typed ${text.length} characters`;
  }
  if (decision.action === "shortcut") {
    const key = String(decision.key ?? "").toLowerCase();
    const keyCodes: Record<string, number> = { return: 36, enter: 36, tab: 48, escape: 53, space: 49, up: 126, down: 125, left: 123, right: 124, delete: 51 };
    const modifiers = (decision.modifiers ?? []).filter((value) => ["command", "option", "control", "shift"].includes(value));
    const using = modifiers.length ? ` using {${modifiers.map((value) => `${value} down`).join(", ")}}` : "";
    if (keyCodes[key]) await runAppleScript(`tell application "System Events" to key code ${keyCodes[key]}${using}`);
    else if (/^[a-z0-9]$/.test(key)) await runAppleScript(`tell application "System Events" to keystroke "${key}"${using}`);
    else throw new Error("The visual model requested an unsupported keyboard shortcut.");
    return `pressed ${[...modifiers, key].join("+")}`;
  }
  if (decision.action === "scroll") {
    const direction = String(decision.key ?? "down").toLowerCase();
    await runAppleScript(`tell application "System Events" to key code ${direction === "up" ? 116 : 121}`);
    return `scrolled ${direction === "up" ? "up" : "down"}`;
  }
  if (decision.action === "wait") { await new Promise((resolve) => setTimeout(resolve, 800)); return "waited"; }
  return "done";
}

export function registerVisualComputerTool(registry: ToolRegistry, config: AppConfig) {
  const tool: ToolDefinition = {
    name: "visual_computer_task",
    description: "Open or activate an application or HTTPS page, then use screenshots and bounded visual reasoning to achieve and independently verify a visible outcome when no semantic tool fits. It may choose a safe default entertainment profile, but never handles passwords, purchases, security settings, deletion, or power controls.",
    risk: "dangerous",
    inputSchema: { type: "object", properties: { application: { type: "string" }, startUrl: { type: "string" }, goal: { type: "string" }, maxSteps: { type: "number" } }, required: ["goal"], additionalProperties: false },
    async execute(input) {
      if (process.platform !== "darwin") return { ok: false, summary: "Visual computer control currently requires macOS." };
      if (!hasOpenAI(config)) return { ok: false, summary: "AI access is required for visual computer control." };
      const accessibility = await runAppleScript('tell application "System Events" to get UI elements enabled').catch(() => ({ stdout: "false" }));
      if (accessibility.stdout.trim() !== "true") return { ok: false, summary: "macOS Accessibility permission is not enabled for the DialDo Node executable." };
      const goal = String(input.goal ?? "").trim().slice(0, 2000);
      if (!goal) return { ok: false, summary: "A visual task goal is required." };
      const application = String(input.application ?? "").replace(/[\r\n]/g, "").trim().slice(0, 100);
      let startUrl = "";
      if (input.startUrl) {
        try {
          const parsed = new URL(String(input.startUrl));
          if (parsed.protocol !== "https:") return { ok: false, summary: "Visual web tasks require an HTTPS starting page." };
          startUrl = parsed.toString();
        } catch { return { ok: false, summary: "The visual task starting page is invalid." }; }
      }
      if (application || startUrl) {
        try {
          const args = application ? ["-a", application, ...(startUrl ? [startUrl] : [])] : [startUrl];
          await execFileAsync("open", args, { timeout: 15_000 });
          await new Promise((resolve) => setTimeout(resolve, 700));
        } catch {
          return { ok: false, summary: `${application || "The starting page"} could not be opened.` };
        }
      }
      const scopedGoal = application ? `In ${application}: ${goal}` : goal;
      const maxSteps = Math.min(Math.max(Math.round(Number(input.maxSteps) || 8), 1), 12);
      const folder = path.join(os.tmpdir(), "dialdo-visual"); const shot = path.join(folder, `${process.pid}-${Date.now()}.png`);
      const size = await desktopSize(); const history: string[] = []; const actionKeys: string[] = []; const usage = { input_tokens: 0, output_tokens: 0 };
      let repeatedProposals = 0; let incompleteVerifications = 0;
      await mkdir(folder, { recursive: true });
      try {
        for (let step = 0; step < maxSteps; step += 1) {
          await execFileAsync("screencapture", ["-x", shot], { timeout: 15_000 });
          await execFileAsync("sips", ["-Z", "1152", shot], { timeout: 15_000 });
          const chosen = await chooseAction(config, scopedGoal, await readFile(shot), history); const decision = chosen.decision;
          usage.input_tokens += chosen.usage?.input_tokens ?? 0; usage.output_tokens += chosen.usage?.output_tokens ?? 0;
          if (decision.outcome === "blocked" || decision.outcome === "needs_clarification") {
            return { ok: false, summary: decision.summary || (decision.outcome === "blocked" ? "The visual task is blocked by a protected or unsafe step." : "The visual task needs clarification."), data: { blocked: true, terminalFailure: true, outcome: decision.outcome, steps: history, usage, usageModel: config.openai.computerModel } };
          }
          if (decision.action === "done") {
            if (decision.outcome !== "completed") {
              history.push(`${step + 1}. completion was not established — ${decision.reason}`);
              continue;
            }
            await new Promise((resolve) => setTimeout(resolve, 300));
            await execFileAsync("screencapture", ["-x", shot], { timeout: 15_000 });
            await execFileAsync("sips", ["-Z", "1152", shot], { timeout: 15_000 });
            const verified = await verifyCompletion(config, scopedGoal, await readFile(shot), history);
            usage.input_tokens += verified.usage?.input_tokens ?? 0; usage.output_tokens += verified.usage?.output_tokens ?? 0;
            if (verified.check.status === "complete") {
              return { ok: true, summary: verified.check.summary || decision.summary || `Visual task finished after ${history.length} action(s).`, data: { taskComplete: true, evidence: verified.check.evidence, steps: history, usage, usageModel: config.openai.computerModel } };
            }
            if (verified.check.status === "blocked") {
              return { ok: false, summary: verified.check.summary || "The visual task reached a protected or unsafe step.", data: { blocked: true, terminalFailure: true, evidence: verified.check.evidence, steps: history, usage, usageModel: config.openai.computerModel } };
            }
            incompleteVerifications += 1;
            history.push(`${step + 1}. independent check found the goal incomplete — ${verified.check.evidence}`);
            if (incompleteVerifications >= 2) return { ok: false, summary: verified.check.summary || "The requested outcome could not be verified.", data: { terminalFailure: true, evidence: verified.check.evidence, steps: history, usage, usageModel: config.openai.computerModel } };
            continue;
          }
          if (decision.outcome !== "in_progress") return { ok: false, summary: decision.summary || "The visual task stopped without a safe next action.", data: { terminalFailure: true, steps: history, usage, usageModel: config.openai.computerModel } };
          const actionKey = visualActionFingerprint(decision);
          const duplicateThreshold = decision.action === "type" ? 1 : decision.action === "click" || decision.action === "shortcut" ? 2 : Number.POSITIVE_INFINITY;
          const recentMatches = actionKeys.slice(-duplicateThreshold).filter((key) => key === actionKey).length;
          if (recentMatches >= duplicateThreshold) {
            repeatedProposals += 1;
            history.push(`${step + 1}. skipped repeated ${decision.action} — choose a distinct action or verify completion`);
            if (repeatedProposals >= 2) return { ok: false, summary: "Visual control stopped because the same action kept repeating without progress.", data: { terminalFailure: true, steps: history, usage, usageModel: config.openai.computerModel } };
            continue;
          }
          const performed = await perform(decision, size.width, size.height);
          history.push(`${step + 1}. ${performed} — ${decision.reason}`);
          actionKeys.push(actionKey); if (actionKeys.length > 6) actionKeys.shift();
          repeatedProposals = 0;
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return { ok: false, summary: `Visual task stopped at the ${maxSteps}-step safety limit.`, data: { terminalFailure: true, steps: history, usage, usageModel: config.openai.computerModel } };
      } finally { await rm(shot, { force: true }); }
    }
  };
  registry.register(tool);
}

export async function executeVisualComputerTask(config: AppConfig, input: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const registry = new ToolRegistry();
  registerVisualComputerTool(registry, config);
  return registry.get("visual_computer_task")!.execute(input, context);
}
