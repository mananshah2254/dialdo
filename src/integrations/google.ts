import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config.js";
import { logger } from "../logger.js";
import { managedRequest } from "../managed-api.js";

const execFileAsync = promisify(execFile);
const SCOPES = [
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.file"
];

function mimeType(file: string) {
  return ({ ".pdf": "application/pdf", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".xls": "application/vnd.ms-excel", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".mp4": "video/mp4", ".mov": "video/quicktime", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".txt": "text/plain" } as Record<string, string>)[path.extname(file).toLowerCase()] ?? "application/octet-stream";
}

export class GoogleService {
  private states = new Map<string, { expiresAt: number; userId: string }>();
  private cached = new Map<string, { token: string; expiresAt: number }>();
  private connectionCache = new Map<string, boolean>();
  private pendingManaged = new Map<string, { attemptId: string; secret: string; expiresAt: number }>();
  private connectionErrors = new Map<string, string>();

  constructor(private config: AppConfig) {}

  private managed() {
    return Boolean(this.config.controlPlane.url && this.config.controlPlane.deviceId && this.config.controlPlane.deviceToken);
  }

  configured() { return this.managed() || Boolean(this.config.google.clientId && this.config.google.clientSecret); }

  async connectionStatus(userId: string) {
    let connected = this.connectionCache.get(userId);
    if (connected === undefined) {
      connected = Boolean(await this.loadRefreshToken(userId)); this.connectionCache.set(userId, connected);
    }
    return {
      available: this.configured(), connected,
      pending: this.pendingManaged.has(userId),
      ...(this.connectionErrors.get(userId) ? { error: this.connectionErrors.get(userId) } : {})
    };
  }

  async authorizationUrl(userId: string) {
    if (this.managed()) {
      const attempt = await managedRequest<{
        attemptId: string; secret: string; expiresAt: string; url: string;
      }>(this.config, "/v1/google/start", { method: "POST", body: {} });
      this.pendingManaged.set(userId, {
        attemptId: attempt.attemptId, secret: attempt.secret, expiresAt: new Date(attempt.expiresAt).getTime()
      });
      this.connectionErrors.delete(userId);
      void this.pollManagedAuthorization(userId);
      return attempt.url;
    }
    if (!this.config.google.clientId) throw new Error("Google email and calendar access is not configured for this installation.");
    const state = randomBytes(24).toString("hex");
    this.states.set(state, { expiresAt: Date.now() + 10 * 60_000, userId });
    const query = new URLSearchParams({
      client_id: this.config.google.clientId,
      redirect_uri: this.config.google.redirectUri,
      response_type: "code",
      access_type: "offline",
      prompt: "consent",
      scope: SCOPES.join(" "),
      state
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${query}`;
  }

  private async pollManagedAuthorization(userId: string) {
    while (true) {
      const pending = this.pendingManaged.get(userId);
      if (!pending) return;
      if (Date.now() >= pending.expiresAt) {
        this.pendingManaged.delete(userId); this.connectionErrors.set(userId, "Google connection expired. Try again."); return;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
      try {
        const result = await managedRequest<{
          status: "pending" | "complete" | "failed"; refreshToken?: string; email?: string; error?: string;
        }>(this.config, "/v1/google/status", {
          method: "POST", body: { attemptId: pending.attemptId, secret: pending.secret }
        });
        if (result.status === "pending") continue;
        if (result.status === "failed") {
          this.pendingManaged.delete(userId); this.connectionErrors.set(userId, result.error || "Google connection failed."); return;
        }
        if (!result.refreshToken) throw new Error("Google completed authorization without a refresh token.");
        await this.saveRefreshToken(userId, result.refreshToken);
        await managedRequest(this.config, "/v1/google/ack", {
          method: "POST", body: { attemptId: pending.attemptId, secret: pending.secret }
        }).catch(() => ({}));
        this.pendingManaged.delete(userId); this.connectionErrors.delete(userId);
        logger.info({ userId }, "Google email and calendar connected");
        return;
      } catch (error) {
        const statusCode = Number((error as { statusCode?: number }).statusCode ?? 0);
        if (statusCode >= 500 || statusCode === 429 || statusCode === 0) continue;
        this.pendingManaged.delete(userId);
        this.connectionErrors.set(userId, error instanceof Error ? error.message : "Google connection failed.");
        return;
      }
    }
  }

  async completeAuthorization(code: string, state: string) {
    const pending = this.states.get(state);
    this.states.delete(state);
    if (!pending || pending.expiresAt < Date.now()) throw new Error("OAuth state is invalid or expired.");
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code, client_id: this.config.google.clientId!, client_secret: this.config.google.clientSecret!,
        redirect_uri: this.config.google.redirectUri, grant_type: "authorization_code"
      }), signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`Google OAuth failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    const tokens = await response.json() as { refresh_token?: string; access_token: string; expires_in: number };
    if (!tokens.refresh_token) throw new Error("Google did not return a refresh token. Revoke the prior grant and reconnect.");
    await this.saveRefreshToken(pending.userId, tokens.refresh_token);
    this.cached.set(pending.userId, { token: tokens.access_token, expiresAt: Date.now() + tokens.expires_in * 1000 });
    return pending.userId;
  }

  async sendEmail(userId: string, to: string, subject: string, body: string, attachments: string[] = []) {
    const cleanSubject = subject.replace(/[\r\n]/g, " ");
    let raw: string;
    if (!attachments.length) {
      raw = [`To: ${to}`, `Subject: ${cleanSubject}`, "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "", body].join("\r\n");
    } else {
      const boundary = `dialdo-${randomBytes(16).toString("hex")}`;
      const parts = [`To: ${to}`, `Subject: ${cleanSubject}`, "MIME-Version: 1.0", `Content-Type: multipart/mixed; boundary="${boundary}"`, "",
        `--${boundary}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: 8bit", "", body];
      let total = 0;
      for (const attachment of attachments) {
        const data = await readFile(attachment); total += data.length;
        if (total > 20 * 1024 * 1024) throw new Error("Email attachments exceed the 20 MB DialDo limit.");
        const filename = path.basename(attachment).replace(/["\r\n]/g, "_");
        const mime = mimeType(filename);
        const encoded = data.toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
        parts.push(`--${boundary}`, `Content-Type: ${mime}; name="${filename}"`, "Content-Transfer-Encoding: base64", `Content-Disposition: attachment; filename="${filename}"`, "", encoded);
      }
      parts.push(`--${boundary}--`, ""); raw = parts.join("\r\n");
    }
    await this.request(userId, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
      method: "POST", body: JSON.stringify({ raw: Buffer.from(raw).toString("base64url") })
    });
    return { ok: true, summary: `Email sent to ${to}${attachments.length ? ` with ${attachments.length} attachment(s)` : ""}.` };
  }

  async createEvent(userId: string, input: { summary: string; start: string; end: string; attendees?: string[]; description?: string; timezone?: string }) {
    const event = await this.request(userId, "https://www.googleapis.com/calendar/v3/calendars/primary/events?sendUpdates=all", {
      method: "POST", body: JSON.stringify({
        summary: input.summary, description: input.description,
        start: { dateTime: input.start, timeZone: input.timezone },
        end: { dateTime: input.end, timeZone: input.timezone },
        attendees: input.attendees?.map((email) => ({ email }))
      })
    }) as { htmlLink?: string };
    return { ok: true, summary: `Calendar event “${input.summary}” created.`, data: { url: event.htmlLink } };
  }

  async uploadFile(userId: string, file: string, folderId?: string) {
    const data = await readFile(file);
    if (data.length > 100 * 1024 * 1024) throw new Error("Drive uploads are limited to 100 MB per task in this MVP.");
    const boundary = `dialdo-${randomBytes(16).toString("hex")}`;
    const metadata = JSON.stringify({ name: path.basename(file), ...(folderId ? { parents: [folderId] } : {}) });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${mimeType(file)}\r\n\r\n`),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`)
    ]);
    const uploaded = await this.request(userId, "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink", {
      method: "POST", headers: { "content-type": `multipart/related; boundary=${boundary}` }, body
    }) as { id: string; name: string; webViewLink?: string };
    return { ok: true, summary: `Uploaded ${uploaded.name} to Google Drive.`, data: { id: uploaded.id, url: uploaded.webViewLink } };
  }

  private async request(userId: string, url: string, init: RequestInit) {
    const token = await this.accessToken(userId);
    const response = await fetch(url, {
      ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers ?? {}) },
      signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error(`Google API failed (${response.status}): ${(await response.text()).slice(0, 400)}`);
    return response.status === 204 ? {} : response.json();
  }

  private async accessToken(userId: string) {
    const cached = this.cached.get(userId);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token;
    const refreshToken = await this.loadRefreshToken(userId);
    if (!refreshToken) throw new Error("Google is not connected. Open Setup and connect Google first.");
    if (this.managed()) {
      const value = await managedRequest<{ accessToken: string; expiresIn: number }>(this.config, "/v1/google/token", {
        method: "POST", body: { refreshToken }
      });
      this.cached.set(userId, { token: value.accessToken, expiresAt: Date.now() + value.expiresIn * 1000 });
      return value.accessToken;
    }
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        refresh_token: refreshToken, client_id: this.config.google.clientId!,
        client_secret: this.config.google.clientSecret!, grant_type: "refresh_token"
      }), signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error(`Google token refresh failed (${response.status}).`);
    const value = await response.json() as { access_token: string; expires_in: number };
    this.cached.set(userId, { token: value.access_token, expiresAt: Date.now() + value.expires_in * 1000 });
    return value.access_token;
  }

  private async loadRefreshToken(userId: string) {
    if (this.config.google.refreshToken) return this.config.google.refreshToken;
    if (process.platform !== "darwin") return undefined;
    try {
      const { stdout } = await execFileAsync("security", ["find-generic-password", "-a", `dialdo:${userId}`, "-s", "google-refresh-token", "-w"]);
      return stdout.trim();
    } catch {
      try {
        const { stdout } = await execFileAsync("security", ["find-generic-password", "-a", `callpilot:${userId}`, "-s", "google-refresh-token", "-w"]);
        const token = stdout.trim();
        await this.saveRefreshToken(userId, token);
        return token;
      } catch { return undefined; }
    }
  }

  private async saveRefreshToken(userId: string, token: string) {
    if (process.platform !== "darwin") throw new Error("Set GOOGLE_REFRESH_TOKEN manually on this platform; automatic storage currently requires macOS Keychain.");
    await execFileAsync("security", ["add-generic-password", "-U", "-a", `dialdo:${userId}`, "-s", "google-refresh-token", "-w", token]);
    this.connectionCache.set(userId, true);
    logger.info({ userId }, "Google refresh token stored in macOS Keychain");
  }

  async disconnect(userId: string) {
    if (this.config.google.refreshToken) throw new Error("Disconnect Google by removing GOOGLE_REFRESH_TOKEN from the environment.");
    if (process.platform !== "darwin") throw new Error("Disconnect Google by removing the configured refresh token from this installation.");
    this.cached.delete(userId); this.connectionCache.set(userId, false); this.pendingManaged.delete(userId); this.connectionErrors.delete(userId);
    for (const account of [`dialdo:${userId}`, `callpilot:${userId}`]) {
      await execFileAsync("security", ["delete-generic-password", "-a", account, "-s", "google-refresh-token"]).catch(() => undefined);
    }
    return { ok: true };
  }
}
