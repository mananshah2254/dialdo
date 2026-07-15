import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin") throw new Error("This installer currently supports macOS LaunchAgents.");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const label = "com.callpilot.agent";
const agents = path.join(os.homedir(), "Library", "LaunchAgents");
const logs = path.join(root, "agentic-calls-data", "logs");
const plist = path.join(agents, `${label}.plist`);
const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const build = spawnSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
if (build.status !== 0) throw new Error("Build failed; service was not installed.");
await mkdir(agents, { recursive: true });
await mkdir(logs, { recursive: true, mode: 0o700 });
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${escape(process.execPath)}</string><string>--experimental-sqlite</string><string>${escape(path.join(root, "dist", "server.js"))}</string></array>
<key>WorkingDirectory</key><string>${escape(root)}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>StandardOutPath</key><string>${escape(path.join(logs, "stdout.log"))}</string>
<key>StandardErrorPath</key><string>${escape(path.join(logs, "stderr.log"))}</string>
<key>ProcessType</key><string>Interactive</string>
</dict></plist>`;
await writeFile(plist, xml, { mode: 0o600 });
spawnSync("launchctl", ["bootout", `gui/${process.getuid()}`, plist], { stdio: "ignore" });
const loaded = spawnSync("launchctl", ["bootstrap", `gui/${process.getuid()}`, plist], { stdio: "inherit" });
if (loaded.status !== 0) throw new Error(`LaunchAgent written to ${plist}, but launchctl could not load it.`);
console.log(`Installed and started ${label}. Logs: ${logs}`);
