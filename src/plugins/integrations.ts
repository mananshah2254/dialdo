import { chromium } from "playwright-core";
import { execFile } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { stat } from "node:fs/promises";
import { promisify } from "node:util";
import twilio from "twilio";
import type { AppConfig } from "../config.js";
import type { GoogleService } from "../integrations/google.js";
import type { ToolDefinition } from "../types.js";
import type { ToolRegistry } from "./registry.js";
import { resolveClosestFile } from "./productivity.js";
import { sendManagedSms } from "../managed-api.js";

const execFileAsync = promisify(execFile);

function appleEscape(value: string) { return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n"); }

async function sendWithAppleMail(to: string, subject: string, body: string, attachments: string[]) {
  if (process.platform !== "darwin") throw new Error("Google is not connected and the zero-cost Apple Mail fallback requires macOS.");
  const attachmentScript = attachments.map((file) => `make new attachment with properties {file name:POSIX file "${appleEscape(file)}"} at after the last paragraph`).join("\n");
  const script = `tell application "Mail"
set newMessage to make new outgoing message with properties {subject:"${appleEscape(subject)}", content:"${appleEscape(body)}" & return, visible:false}
tell newMessage
make new to recipient at end of to recipients with properties {address:"${appleEscape(to)}"}
${attachmentScript}
send
end tell
end tell`;
  await execFileAsync("osascript", ["-e", script], { timeout: 30_000 });
  return { ok: true, summary: `Email sent to ${to}${attachments.length ? ` with ${attachments.length} attachment(s)` : ""} using Apple Mail.` };
}

function httpsUrl(raw: unknown) {
  const url = new URL(String(raw));
  if (url.protocol !== "https:") throw new Error("Only HTTPS browser automation is allowed.");
  return url.toString();
}

function workspacePath(raw: unknown, root: string) {
  const value = String(raw); const expanded = value === "~" ? os.homedir() : value.startsWith("~/") ? path.join(os.homedir(), value.slice(2)) : value;
  const file = path.resolve(root, expanded); const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative)) throw new Error("Attachment is outside this user's workspace.");
  return file;
}

async function attachmentPath(raw: unknown, root: string) {
  const requested = workspacePath(raw, root);
  try {
    if ((await stat(requested)).isFile()) return requested;
  } catch { /* use the confidence-based filename resolver below */ }
  return (await resolveClosestFile(requested, root)).path;
}

export function registerIntegrationTools(registry: ToolRegistry, config: AppConfig, google: GoogleService) {
  const sendEmail: ToolDefinition = {
    name: "send_email",
    description: "Send email through connected Gmail or the zero-cost configured Apple Mail app, optionally with fuzzy-matched local attachments. For 'email me', omit to and use the profile email.",
    risk: "external",
    inputSchema: {
      type: "object", properties: {
        to: { type: "string" }, subject: { type: "string" }, body: { type: "string" }, attachments: { type: "array", items: { type: "string" } }
      }, required: ["subject", "body"], additionalProperties: false
    },
    async execute(input, context) {
      const to = String(input.to ?? context.preferredEmail ?? "");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { ok: false, summary: "I need the recipient's email address; no profile email is configured." };
      const attachments = Array.isArray(input.attachments) ? await Promise.all(input.attachments.slice(0, 5).map((file) => attachmentPath(file, context.workspaceRoot))) : [];
      const subject = String(input.subject ?? "").slice(0, 200); const body = String(input.body ?? "").slice(0, 20_000);
      const googleStatus = await google.connectionStatus(context.userId);
      return googleStatus.connected ? google.sendEmail(context.userId, to, subject, body, attachments) : sendWithAppleMail(to, subject, body, attachments);
    }
  };

  const sendSms: ToolDefinition = {
    name: "send_sms",
    description: "Send a short SMS result to the caller or another explicitly provided E.164 number using the user's agent number.",
    risk: "external",
    inputSchema: { type: "object", properties: { message: { type: "string" }, to: { type: "string" } }, required: ["message"], additionalProperties: false },
    async execute(input, context) {
      const to = String(input.to ?? context.caller); const from = context.agentNumber;
      if (!/^\+[1-9]\d{7,14}$/.test(to) || !from) return { ok: false, summary: "A valid destination and assigned SMS-capable agent number are required." };
      if (config.controlPlane.url) await sendManagedSms(config, { to, body: String(input.message).slice(0, 1500) });
      else {
        if (!config.twilio.accountSid || !config.twilio.authToken) return { ok: false, summary: "Twilio is not configured." };
        await twilio(config.twilio.accountSid, config.twilio.authToken).messages.create({ from, to, body: String(input.message).slice(0, 1500) });
      }
      return { ok: true, summary: `SMS sent to ${to}.` };
    }
  };

  const calendar: ToolDefinition = {
    name: "create_calendar_event",
    description: "Create a Google Calendar event and optionally invite attendees. Times must be ISO 8601.",
    risk: "external",
    inputSchema: {
      type: "object", properties: {
        summary: { type: "string" }, start: { type: "string" }, end: { type: "string" },
        attendees: { type: "array", items: { type: "string" } }, description: { type: "string" }, timezone: { type: "string" }
      }, required: ["summary", "start", "end"], additionalProperties: false
    },
    async execute(input, context) {
      const googleStatus = await google.connectionStatus(context.userId);
      if (!googleStatus.connected) return { ok: false, summary: "Connect Google Email & Calendar in DialDo Setup before creating calendar events." };
      const start = String(input.start); const end = String(input.end);
      if (!Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end)) || Date.parse(end) <= Date.parse(start)) {
        return { ok: false, summary: "Event start and end must be valid ISO times, with end after start." };
      }
      return google.createEvent(context.userId, {
        summary: String(input.summary).slice(0, 300), start, end,
        attendees: Array.isArray(input.attendees) ? input.attendees.map(String).slice(0, 20) : undefined,
        description: input.description ? String(input.description).slice(0, 10_000) : undefined,
        timezone: input.timezone ? String(input.timezone) : undefined
      });
    }
  };

  const driveUpload: ToolDefinition = {
    name: "upload_google_drive",
    description: "Upload a local file from the user's workspace to Google Drive, optionally into a Drive folder ID.",
    risk: "external",
    inputSchema: { type: "object", properties: { path: { type: "string" }, folderId: { type: "string" } }, required: ["path"], additionalProperties: false },
    async execute(input, context) {
      const googleStatus = await google.connectionStatus(context.userId);
      if (!googleStatus.connected) return { ok: false, summary: "Connect Google Email & Calendar in DialDo Setup before uploading to Drive." };
      const file = workspacePath(input.path, context.workspaceRoot);
      return google.uploadFile(context.userId, file, input.folderId ? String(input.folderId).slice(0, 200) : undefined);
    }
  };

  const browserAutomation: ToolDefinition = {
    name: "browser_automation",
    description: "Use an isolated local Chromium session to open a page, extract text, click an element, or fill a field.",
    risk: "dangerous",
    inputSchema: {
      type: "object", properties: {
        url: { type: "string" }, action: { type: "string", enum: ["extract", "click", "fill"] },
        selector: { type: "string" }, text: { type: "string" }
      }, required: ["url", "action"], additionalProperties: false
    },
    async execute(input) {
      if (!config.browser.executable) return { ok: false, summary: "CHROME_EXECUTABLE is not configured." };
      const browser = await chromium.launch({ executablePath: config.browser.executable, headless: config.browser.headless });
      try {
        const context = await browser.newContext({ acceptDownloads: false });
        const page = await context.newPage();
        await page.goto(httpsUrl(input.url), { waitUntil: "domcontentloaded", timeout: 20_000 });
        const action = String(input.action);
        if (action === "extract") {
          const data = { title: await page.title(), text: (await page.locator("body").innerText()).slice(0, 12_000), url: page.url() };
          return { ok: true, summary: `Read ${data.title || data.url}.`, data };
        }
        const selector = String(input.selector ?? "").slice(0, 500);
        if (!selector) return { ok: false, summary: "A selector is required for click or fill." };
        const locator = page.locator(selector);
        if (await locator.count() !== 1) return { ok: false, summary: "The selector must match exactly one visible element." };
        if (action === "click") await locator.click({ timeout: 10_000 });
        else await locator.fill(String(input.text ?? "").slice(0, 5_000), { timeout: 10_000 });
        return { ok: true, summary: `${action === "click" ? "Clicked" : "Filled"} ${selector}.`, data: { url: page.url(), title: await page.title() } };
      } finally { await browser.close(); }
    }
  };

  registry.register(sendEmail);
  registry.register(sendSms);
  registry.register(calendar);
  registry.register(driveUpload);
  registry.register(browserAutomation);
}
