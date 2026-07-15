import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { config } from "../config.js";
import { hasOpenAI } from "../openai.js";
import { TaskStore } from "../store.js";

const store = new TaskStore(config.dataDir);
await store.load();
const users = store.listUsers().filter((user) => user.enabled);

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
function add(name: string, ok: boolean, detail: string) { checks.push({ name, ok, detail }); }

add("Node.js", Number(process.versions.node.split(".")[0]) >= 22, process.versions.node);
const callerCount = users.reduce((sum, user) => sum + user.allowedCallers.length, 0);
add("Caller allowlist", users.length ? users.every((user) => user.allowedCallers.length > 0) : config.allowedCallers.size > 0 || !config.production, users.length ? `${callerCount} number(s) across ${users.length} user(s)` : config.allowedCallers.size ? `${config.allowedCallers.size} number(s)` : "empty");
add("Spoken PIN", users.length ? users.every((user) => Boolean(user.pinHash)) : Boolean(config.pairingPin) || !config.production, users.length ? `${users.length} user PIN(s) configured` : config.pairingPin ? "configured" : "not configured");
add("Public tunnel", Boolean(config.publicBaseUrl) || config.phoneMode === "browser", config.publicBaseUrl ?? "not configured");
add("OpenAI", hasOpenAI(config) || config.speech.provider === "local", hasOpenAI(config) ? (config.controlPlane.url ? "managed proxy" : "configured") : "not configured");
add("Twilio", Boolean(config.twilio.accountSid && config.twilio.authToken && (users.length ? users.every((user) => user.phoneNumber) : config.twilio.phoneNumber)) || config.phoneMode === "browser", users.length ? `${config.phoneMode}; ${users.filter((user) => user.phoneNumber).length}/${users.length} number(s) assigned` : config.phoneMode);
add("Google OAuth", Boolean(config.google.clientId && config.google.clientSecret), config.google.clientId ? "client configured" : "optional / not configured");

try { await access(config.workspaceRoot, constants.R_OK); add("Workspace", true, config.workspaceRoot); }
catch { add("Workspace", false, `cannot read ${config.workspaceRoot}`); }
for (const user of users) {
  try { await access(user.workspaceRoot, constants.R_OK); add(`Workspace (${user.id})`, true, user.workspaceRoot); }
  catch { add(`Workspace (${user.id})`, false, `cannot read ${user.workspaceRoot}`); }
}
if (config.browser.executable) {
  try { await access(config.browser.executable, constants.X_OK); add("Browser automation", true, config.browser.executable); }
  catch { add("Browser automation", false, `not executable: ${config.browser.executable}`); }
}

for (const check of checks) console.log(`${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`);
store.close();
if (checks.some((check) => !check.ok && !check.detail.startsWith("optional"))) process.exitCode = 1;
