import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type { ToolDefinition, ToolResult } from "../types.js";
import type { ToolRegistry } from "./registry.js";

const execFileAsync = promisify(execFile);

function run(command: string, args: string[]): Promise<ToolResult> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"] }); let output = "";
    child.stdout.on("data", (chunk) => { output += String(chunk); }); child.stderr.on("data", (chunk) => { output += String(chunk); });
    child.on("error", (error) => resolve({ ok: false, summary: error.message }));
    child.on("close", (code) => resolve({ ok: code === 0, summary: code === 0 ? "macOS action completed." : output.trim() || `Exited ${code}` }));
  });
}

function escapeApple(value: string) { return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"'); }

export function registerMacTools(registry: ToolRegistry) {
  const inspector: ToolDefinition = {
    name: "inspect_desktop_state",
    description: "Read the frontmost app, visible apps, and window titles without changing the desktop. Use before visual control when current UI state matters.",
    risk: "read",
    inputSchema: { type: "object", properties: { application: { type: "string" } }, additionalProperties: false },
    async execute(input) {
      if (process.platform !== "darwin") return { ok: false, summary: "Desktop inspection is only available on macOS." };
      try {
        const stateScript = 'tell application "System Events"\nset frontName to name of first application process whose frontmost is true\nset visibleNames to name of every application process whose visible is true\nreturn frontName & linefeed & (visibleNames as string)\nend tell';
        const { stdout } = await execFileAsync("osascript", ["-e", stateScript], { timeout: 15_000 });
        const [frontmost = "Unknown", visibleLine = ""] = stdout.trim().split(/\r?\n/, 2);
        const requested = String(input.application ?? "").replace(/[\r\n]/g, "").trim().slice(0, 100);
        const application = requested || frontmost;
        let windows: string[] = [];
        try {
          const windowScript = `tell application "System Events"\ntell application process "${escapeApple(application)}"\nset windowNames to name of every window\nreturn windowNames as string\nend tell\nend tell`;
          const output = await execFileAsync("osascript", ["-e", windowScript], { timeout: 15_000 });
          windows = output.stdout.trim().split(/,\s*/).filter(Boolean).slice(0, 20);
        } catch { /* app may not be running or expose accessible windows */ }
        const visibleApplications = visibleLine.split(/,\s*/).filter(Boolean).slice(0, 30);
        const windowSummary = windows.length ? ` Its visible windows include ${windows.slice(0, 3).join(", ")}.` : "";
        return {
          ok: true,
          summary: `${frontmost} is frontmost.${windowSummary}`,
          data: { frontmost, visibleApplications, inspectedApplication: application, windows }
        };
      } catch (error) {
        return { ok: false, summary: `Desktop state could not be inspected: ${(error as Error).message}` };
      }
    }
  };
  const tool: ToolDefinition = {
    name: "macos_system_control",
    description: "Control macOS volume, brightness, visible apps, display sleep, lock, restart, or shutdown using bounded semantic actions.",
    risk: "dangerous",
    inputSchema: { type: "object", properties: {
      action: { type: "string", enum: ["set_volume", "mute", "unmute", "set_brightness", "hide_all_apps", "quit_application", "sleep_display", "lock_screen", "shutdown", "restart"] },
      value: { type: "number" }, application: { type: "string" }
    }, required: ["action"], additionalProperties: false },
    async execute(input) {
      if (process.platform !== "darwin") return { ok: false, summary: "macOS system control is only available on macOS." };
      const action = String(input.action);
      if (action === "set_volume") {
        const value = Math.min(Math.max(Math.round(Number(input.value)), 0), 100);
        if (!Number.isFinite(value)) return { ok: false, summary: "Volume must be between 0 and 100." };
        return run("osascript", ["-e", `set volume output volume ${value} without output muted`]);
      }
      if (action === "mute" || action === "unmute") return run("osascript", ["-e", `set volume ${action === "mute" ? "with" : "without"} output muted`]);
      if (action === "set_brightness") {
        const value = Math.min(Math.max(Math.round(Number(input.value)), 0), 100);
        if (!Number.isFinite(value)) return { ok: false, summary: "Brightness must be between 0 and 100." };
        const increases = Math.round(value / 6.25);
        return run("osascript", ["-e", `tell application "System Events"\nrepeat 16 times\nkey code 145\nend repeat\nrepeat ${increases} times\nkey code 144\nend repeat\nend tell`]);
      }
      if (action === "hide_all_apps") return run("osascript", ["-e", 'tell application "System Events" to set visible of every process whose visible is true to false']);
      if (action === "quit_application") {
        const application = String(input.application ?? "").replace(/[\r\n]/g, "").slice(0, 100);
        if (!application) return { ok: false, summary: "An application name is required." };
        return run("osascript", ["-e", `tell application "${escapeApple(application)}" to quit`]);
      }
      if (action === "sleep_display") return run("pmset", ["displaysleepnow"]);
      if (action === "lock_screen") return run("osascript", ["-e", 'tell application "System Events" to keystroke "q" using {command down, control down}']);
      if (action === "shutdown" || action === "restart") return run("osascript", ["-e", `tell application "System Events" to ${action === "shutdown" ? "shut down" : "restart"}`]);
      return { ok: false, summary: "Unsupported macOS system action." };
    }
  };
  registry.register(inspector);
  registry.register(tool);
}
