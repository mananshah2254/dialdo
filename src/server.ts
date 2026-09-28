import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import express from "express";
import twilio from "twilio";
import { WebSocketServer, WebSocket } from "ws";
import { z } from "zod";
import { AgentBrain } from "./agent.js";
import { resolvePublicArtifact } from "./artifacts.js";
import { config, type AppConfig } from "./config.js";
import { GoogleService } from "./integrations/google.js";
import { logger } from "./logger.js";
import { MediaSession } from "./media-session.js";
import { conversationRelayResponse } from "./call-lifecycle.js";
import { Notifier } from "./notifier.js";
import { Orchestrator } from "./orchestrator.js";
import { DeviceRelay } from "./device-relay.js";
import { hasOpenAI } from "./openai.js";
import { createTwilioPhoneInventory, provisionDedicatedNumber, type PhoneInventory } from "./phone-provisioning.js";
import { createRegistry } from "./plugins/builtins.js";
import { SecurityPolicy } from "./security.js";
import { hashPin } from "./security.js";
import { TaskStore } from "./store.js";
import { SpeechService } from "./speech.js";
import { completionVoiceXml, mediaVoiceXml, validateTwilioRequest, validateTwilioWebSocket, voiceXml } from "./twilio.js";
import type { UserProfile } from "./types.js";
import { managedRequest } from "./managed-api.js";
import { DEFAULT_USER_MODEL, isUserModel, USER_MODELS } from "./models.js";

export type DesktopRuntime = {
  state(): Record<string, unknown>;
  updateState?(): Record<string, unknown>;
  checkForUpdates?(manual?: boolean): Promise<Record<string, unknown>>;
  downloadUpdate?(): Promise<Record<string, unknown>>;
  installUpdate?(): void;
  permissionState?(): Promise<Record<string, boolean | null | string>>;
  requestPermission?(pane: string): Promise<Record<string, boolean | null | string>>;
  saveSettings(input: Record<string, unknown>): Promise<void>;
  chooseDirectory(): Promise<string | undefined>;
  setLaunchAtLogin(enabled: boolean): void;
  restart(): void;
  twilioConfiguration?(): { accountSid?: string; authToken?: string; publicBaseUrl?: string };
  managedConfiguration?(): { controlPlaneUrl?: string; deviceId?: string; deviceToken?: string };
};

export type AppDependencies = {
  createPhoneInventory?: (accountSid: string, authToken: string) => PhoneInventory;
};

const execFileAsync = promisify(execFile);

const e164 = /^\+[1-9]\d{7,14}$/;
const userInput = z.object({
  id: z.string().regex(/^[a-z0-9_-]{2,40}$/).optional(),
  name: z.string().trim().min(1).max(100),
  phoneNumber: z.string().regex(e164).optional().or(z.literal("")),
  workspaceRoot: z.string().trim().min(1),
  allowedCallers: z.array(z.string().regex(e164)).min(1).max(20),
  pin: z.string().regex(/^\d{4,12}$/).optional(),
  notifyChannel: z.enum(["email", "sms", "none"]),
  notifyTo: z.string().trim().max(320).optional().or(z.literal("")),
  model: z.enum(USER_MODELS),
  enabled: z.boolean().default(true)
});

const desktopSettingsInput = z.object({
  onboardingComplete: z.boolean().default(true),
  openaiApiKey: z.string().trim().max(300).optional().or(z.literal("")),
  openaiModel: z.enum(USER_MODELS).default(DEFAULT_USER_MODEL),
  twilioAccountSid: z.string().trim().regex(/^AC[a-fA-F0-9]{32}$/).optional().or(z.literal("")),
  twilioAuthToken: z.string().trim().max(200).optional().or(z.literal("")),
  twilioWebhookAuthToken: z.string().trim().max(200).optional().or(z.literal("")),
  publicBaseUrl: z.string().trim().url().refine((value) => value.startsWith("https://"), "Tunnel URL must use HTTPS.").optional().or(z.literal("")),
  cloudflareTunnelToken: z.string().trim().max(3000).optional().or(z.literal("")),
  phoneMode: z.enum(["managed", "twilio-media", "twilio-relay", "browser"]).default("managed"),
  controlPlaneUrl: z.string().trim().url().refine((value) => value.startsWith("https://"), "Managed service URL must use HTTPS.").optional().or(z.literal("")),
  speechProvider: z.enum(["openai", "local"]).default("openai"),
  googleClientId: z.string().trim().max(300).optional().or(z.literal("")),
  googleClientSecret: z.string().trim().max(300).optional().or(z.literal("")),
  launchAtLogin: z.boolean().default(true)
});

const quickUserInput = userInput.omit({ phoneNumber: true, enabled: true }).extend({
  areaCode: z.coerce.number().int().min(200).max(999),
  confirmPurchase: z.literal(true),
  requestId: z.string().uuid(),
  enrollmentCode: z.string().trim().max(300).optional().or(z.literal(""))
}).superRefine((input, context) => {
  if (input.notifyChannel === "email" && !z.string().email().safeParse(input.notifyTo).success) context.addIssue({ code: z.ZodIssueCode.custom, path: ["notifyTo"], message: "Enter a valid notification email." });
  if (input.notifyChannel === "sms" && !e164.test(input.notifyTo ?? "")) context.addIssue({ code: z.ZodIssueCode.custom, path: ["notifyTo"], message: "Enter a notification number in E.164 format." });
});

function publicUser({ pinHash: _pinHash, provisioningRequestId: _provisioningRequestId, ...user }: UserProfile) { return user; }

function usageSummary(tasks: ReturnType<TaskStore["list"]>, users: UserProfile[]) {
  const byUser = users.map((user) => {
    const records = tasks.filter((task) => task.userId === user.id);
    const totals = records.reduce((sum, task) => ({
      inputTokens: sum.inputTokens + (task.usage?.inputTokens ?? 0),
      outputTokens: sum.outputTokens + (task.usage?.outputTokens ?? 0),
      estimatedUsd: sum.estimatedUsd + (task.usage?.estimatedUsd ?? 0)
    }), { inputTokens: 0, outputTokens: 0, estimatedUsd: 0 });
    return { userId: user.id, tasks: records.length, ...totals };
  });
  return {
    byUser,
    totals: byUser.reduce((sum, row) => ({
      tasks: sum.tasks + row.tasks, inputTokens: sum.inputTokens + row.inputTokens,
      outputTokens: sum.outputTokens + row.outputTokens, estimatedUsd: sum.estimatedUsd + row.estimatedUsd
    }), { tasks: 0, inputTokens: 0, outputTokens: 0, estimatedUsd: 0 }),
    projection: { localSpeechPerUser: 2.04, cloudSpeechLowPerUser: 2.49, cloudSpeechHighPerUser: 2.99 }
  };
}

function isLocalRequest(req: express.Request) {
  if (req.header("cf-connecting-ip") || req.header("x-forwarded-for")) return false;
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "");
}

function htmlEscape(value: string) {
  return value.replace(/[<>&"']/g, (character) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&#39;" })[character]!);
}

function googleResultPage(title: string, message: string, success: boolean) {
  return `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>${htmlEscape(title)} · DialDo</title><style>body{font:17px system-ui;background:#f3f0e9;color:#181713;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:520px;padding:42px;text-align:center;background:#fffdf8;border:1px solid #d8d2c7;border-radius:24px;box-shadow:12px 12px 0 ${success ? "#d7ff43" : "#ff5c35"}}h1{font-size:28px}p{line-height:1.55;color:#615b52}</style><main><h1>${htmlEscape(title)}</h1><p>${htmlEscape(message)}</p></main>`;
}

export async function createApp(appConfig: AppConfig = config, desktopRuntime?: DesktopRuntime, dependencies: AppDependencies = {}) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=()");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss:; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    if (req.path.startsWith("/api/") || req.path.startsWith("/auth/")) res.setHeader("Cache-Control", "no-store");
    next();
  });
  const server = createServer(app);
  const store = new TaskStore(appConfig.dataDir);
  await store.load();
  for (const user of store.listUsers()) {
    if (!isUserModel(user.model)) store.putUser({ ...user, model: appConfig.openai.model });
  }
  const google = new GoogleService(appConfig);
  const tools = createRegistry(appConfig, google);
  const speech = new SpeechService(appConfig);
  const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), new AgentBrain(appConfig, tools), new Notifier(appConfig, google));
  const relay = appConfig.phoneMode === "managed" && appConfig.controlPlane.url && appConfig.controlPlane.deviceId && appConfig.controlPlane.deviceToken
    ? new DeviceRelay(appConfig, store, orchestrator, speech) : undefined;
  const uiClients = new Set<WebSocket>();
  const createPhoneInventory = dependencies.createPhoneInventory ?? createTwilioPhoneInventory;
  let userProvisioning = false;

  const desktopManagedRequest = async <T extends Record<string, unknown>>(pathname: string, options: {
    method?: string; body?: Record<string, unknown>; authenticated?: boolean;
  } = {}) => {
    const managed = desktopRuntime?.managedConfiguration?.();
    if (!managed?.controlPlaneUrl || !managed.deviceId || !managed.deviceToken) throw Object.assign(new Error("Managed DialDo setup is unavailable."), { statusCode: 503 });
    const response = await fetch(`${managed.controlPlaneUrl.replace(/\/$/, "")}${pathname}`, {
      method: options.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(options.authenticated === false ? {} : { authorization: `Bearer ${managed.deviceId}.${managed.deviceToken}` })
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      signal: AbortSignal.timeout(30_000)
    });
    const result = await response.json().catch(() => ({})) as T & { error?: string };
    if (!response.ok) throw Object.assign(new Error(result.error || `Managed service request failed (${response.status}).`), { statusCode: response.status, data: result });
    return result;
  };

  app.use(express.urlencoded({
    extended: false,
    verify: (req, _res, buffer) => { (req as express.Request & { rawBody?: Buffer }).rawBody = Buffer.from(buffer); }
  }));
  app.use(express.json());
  app.use((req, res, next) => {
    const proxied = Boolean(req.header("cf-connecting-ip") || req.header("x-forwarded-for"));
    const publicPaths = new Set(["/health", "/twilio/voice", "/twilio/complete"]);
    const temporaryArtifact = /^\/public-artifacts\/[a-f0-9]{64}\.(?:png|jpg|jpeg)$/.test(req.path);
    if (proxied && !publicPaths.has(req.path) && !temporaryArtifact) return res.status(404).send("Not found");
    next();
  });
  app.get("/public-artifacts/:name", async (req, res) => {
    const file = await resolvePublicArtifact(appConfig, req.params.name);
    if (!file) return res.status(404).send("Not found");
    res.setHeader("Cache-Control", "private, max-age=300"); res.setHeader("X-Content-Type-Options", "nosniff");
    return res.sendFile(file);
  });
  app.use(express.static(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../public")));
  const localOnly: express.RequestHandler = (req, res, next) => {
    const token = req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? req.query.token;
    if (isLocalRequest(req) || (appConfig.dashboardToken && token === appConfig.dashboardToken)) return next();
    res.status(403).json({ error: "The dashboard API is local-only." });
  };
  app.get("/health", (_req, res) => res.json({ ok: true }));
  app.use("/api", localOnly);
  app.get("/api/state", (_req, res) => {
    const users = store.listUsers();
    const tasks = store.list();
    res.json({
    connected: true, mode: hasOpenAI(appConfig) ? "ai" : "demo", publicUrl: appConfig.controlPlane.url ?? appConfig.publicBaseUrl,
    phone: appConfig.twilio.phoneNumber, phoneMode: appConfig.phoneMode, googleConfigured: google.configured(),
    managed: appConfig.phoneMode === "managed", relayConnected: relay?.connected ?? false,
    speechProvider: appConfig.speech.provider, allowedCallers: appConfig.allowedCallers.size,
    users: users.map(publicUser), tasks, tools: tools.publicDefinitions(), usage: usageSummary(tasks, users),
    setup: {
      twilio: appConfig.phoneMode === "managed" || Boolean(appConfig.twilio.accountSid && appConfig.twilio.authToken),
      openai: hasOpenAI(appConfig), tunnel: appConfig.phoneMode === "managed" || Boolean(appConfig.publicBaseUrl), google: google.configured(),
      browser: Boolean(appConfig.browser.executable), production: appConfig.production
    }, desktop: desktopRuntime?.state() ?? { isDesktopApp: false }
    });
  });
  app.delete("/api/tasks/:id", (req, res) => {
    if (!store.deleteTask(req.params.id)) return res.status(404).json({ error: "Task not found." });
    return res.json({ ok: true });
  });
  app.delete("/api/tasks", (_req, res) => {
    const deleted = store.clearTasks();
    return res.json({ ok: true, deleted });
  });
  app.get("/api/billing", async (_req, res, next) => {
    try {
      if (appConfig.phoneMode !== "managed") return res.json({ state: "disabled", allowed: true });
      return res.json(desktopRuntime ? await desktopManagedRequest("/v1/billing") : await managedRequest(appConfig, "/v1/billing"));
    } catch (error) { next(error); }
  });
  app.get("/api/account", async (_req, res, next) => {
    try {
      if (!desktopRuntime || appConfig.phoneMode !== "managed") return res.json({ signedIn: false });
      const result = await desktopManagedRequest<{ account?: Record<string, unknown>; number?: string }>("/v1/account");
      return res.json({ signedIn: Boolean(result.account), ...result });
    } catch (error) {
      if ([401, 404].includes(Number((error as { statusCode?: number }).statusCode))) return res.json({ signedIn: false });
      next(error);
    }
  });
  app.get("/api/google/status", async (req, res, next) => {
    try {
      const userId = z.string().min(1).max(100).parse(req.query.user);
      if (!store.getUser(userId)) return res.status(404).json({ error: "User profile not found." });
      return res.json(await google.connectionStatus(userId));
    } catch (error) { next(error); }
  });
  app.post("/api/google/start", async (req, res, next) => {
    try {
      const input = z.object({ userId: z.string().min(1).max(100) }).parse(req.body);
      if (!store.getUser(input.userId)) return res.status(404).json({ error: "User profile not found." });
      return res.status(201).json({ url: await google.authorizationUrl(input.userId) });
    } catch (error) { next(error); }
  });
  app.delete("/api/google", async (req, res, next) => {
    try {
      const input = z.object({ userId: z.string().min(1).max(100) }).parse(req.body);
      if (!store.getUser(input.userId)) return res.status(404).json({ error: "User profile not found." });
      return res.json(await google.disconnect(input.userId));
    } catch (error) { next(error); }
  });
  app.post("/api/account/google/start", async (req, res, next) => {
    try {
      z.object({ acceptTerms: z.literal(true) }).parse(req.body);
      const managed = desktopRuntime?.managedConfiguration?.();
      const desktopState = desktopRuntime?.state() ?? {};
      if (!managed?.deviceId || !managed.deviceToken) return res.status(503).json({ error: "This Mac installation identity is unavailable." });
      return res.status(201).json(await desktopManagedRequest("/v1/auth/google/start", {
        method: "POST", authenticated: false, body: {
          deviceId: managed.deviceId, deviceToken: managed.deviceToken,
          label: String(desktopState.defaultOwnerName ?? "DialDo Mac").slice(0, 100),
          acceptTerms: true
        }
      }));
    } catch (error) { next(error); }
  });
  app.post("/api/account/google/status", async (req, res, next) => {
    try {
      const input = z.object({ attemptId: z.string().uuid(), secret: z.string().min(32).max(256) }).parse(req.body);
      return res.json(await desktopManagedRequest("/v1/auth/google/status", { method: "POST", authenticated: false, body: input }));
    } catch (error) { next(error); }
  });
  app.post("/api/account/access", async (req, res, next) => {
    try {
      const input = z.object({ code: z.string().trim().max(128).optional() }).parse(req.body ?? {});
      return res.json(await desktopManagedRequest("/v1/access/verify", { method: "POST", body: input }));
    } catch (error) { next(error); }
  });
  app.post("/api/billing/checkout", async (req, res, next) => {
    try {
      const body = { ...(req.body?.email ? { email: String(req.body.email) } : {}) };
      return res.json(desktopRuntime
        ? await desktopManagedRequest("/v1/billing/checkout", { method: "POST", body })
        : await managedRequest(appConfig, "/v1/billing/checkout", { method: "POST", body }));
    }
    catch (error) { next(error); }
  });
  app.post("/api/billing/portal", async (_req, res, next) => {
    try {
      return res.json(desktopRuntime
        ? await desktopManagedRequest("/v1/billing/portal", { method: "POST", body: {} })
        : await managedRequest(appConfig, "/v1/billing/portal", { method: "POST", body: {} }));
    }
    catch (error) { next(error); }
  });
  app.get("/api/desktop/settings", (_req, res) => {
    if (!desktopRuntime) return res.status(404).json({ error: "Desktop settings are unavailable in server mode." });
    res.json({ desktop: desktopRuntime.state() });
  });
  app.post("/api/desktop/settings", async (req, res, next) => {
    try {
      if (!desktopRuntime) return res.status(404).json({ error: "Desktop settings are unavailable in server mode." });
      const input = desktopSettingsInput.parse(req.body); desktopRuntime.setLaunchAtLogin(input.launchAtLogin); await desktopRuntime.saveSettings(input);
      res.json({ ok: true, restartRequired: true, desktop: desktopRuntime.state() });
    } catch (error) { next(error); }
  });
  app.post("/api/desktop/choose-directory", async (_req, res, next) => {
    try { if (!desktopRuntime) return res.status(404).json({ error: "Directory chooser is unavailable in server mode." }); res.json({ path: await desktopRuntime.chooseDirectory() }); }
    catch (error) { next(error); }
  });
  app.post("/api/desktop/restart", (_req, res) => {
    if (!desktopRuntime) return res.status(404).json({ error: "Desktop restart is unavailable in server mode." });
    res.json({ ok: true }); setTimeout(() => desktopRuntime.restart(), 200);
  });
  app.get("/api/desktop/update", (_req, res) => {
    if (!desktopRuntime?.updateState) return res.status(404).json({ error: "Desktop updates are unavailable in server mode." });
    res.json({ update: desktopRuntime.updateState() });
  });
  app.post("/api/desktop/update/check", async (_req, res, next) => {
    try {
      if (!desktopRuntime?.checkForUpdates) return res.status(404).json({ error: "Desktop updates are unavailable in server mode." });
      res.json({ update: await desktopRuntime.checkForUpdates(true) });
    } catch (error) { next(error); }
  });
  app.post("/api/desktop/update/download", async (_req, res, next) => {
    try {
      if (!desktopRuntime?.downloadUpdate) return res.status(404).json({ error: "Desktop updates are unavailable in server mode." });
      res.json({ update: await desktopRuntime.downloadUpdate() });
    } catch (error) { next(error); }
  });
  app.post("/api/desktop/update/install", (_req, res, next) => {
    try {
      if (!desktopRuntime?.installUpdate) return res.status(404).json({ error: "Desktop updates are unavailable in server mode." });
      res.json({ ok: true });
      setTimeout(() => {
        try { desktopRuntime.installUpdate?.(); }
        catch (error) { console.error("DialDo update installation could not start", error); }
      }, 200);
    } catch (error) { next(error); }
  });
  app.get("/api/permissions", async (_req, res) => {
    const desktopPermissions = await desktopRuntime?.permissionState?.();
    let accessibility = false;
    if (typeof desktopPermissions?.accessibility === "boolean") accessibility = desktopPermissions.accessibility;
    else try { accessibility = (await execFileAsync("osascript", ["-e", "tell application \"System Events\" to get UI elements enabled"], { timeout: 2_000 })).stdout.trim() === "true"; } catch { /* unavailable or awaiting local approval */ }
    const readable = async (target: string) => { try { await access(target, constants.R_OK | constants.W_OK); return true; } catch { return false; } };
    res.json({
      accessibility,
      downloads: await readable(path.join(process.env.HOME ?? "", "Downloads")),
      desktop: await readable(path.join(process.env.HOME ?? "", "Desktop")),
      automation: desktopPermissions?.automation ?? null,
      appManagement: desktopPermissions?.appManagement ?? null,
      screenRecording: desktopPermissions?.screenRecording ?? null,
      nodeExecutable: process.execPath
    });
  });
  app.post("/api/permissions/open", async (req, res, next) => {
    try {
      const pane = String(req.body.pane ?? "accessibility");
      const urls: Record<string, string> = {
        accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        fullDisk: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
        automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
        appManagement: "x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles",
        screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
      };
      if (!urls[pane]) return res.status(400).json({ error: "Unknown permission pane." });
      if (desktopRuntime?.requestPermission) {
        const result = await desktopRuntime.requestPermission(pane);
        return res.json({ ok: true, pane, executable: process.execPath, ...result });
      }
      await execFileAsync("open", [urls[pane]]);
      res.json({ ok: true, pane, executable: process.execPath, openedSettings: true });
    } catch (error) { next(error); }
  });
  app.post("/api/users", async (req, res, next) => {
    try {
      const input = userInput.parse(req.body);
      const id = input.id ?? input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
      if (!id || store.getUser(id)) return res.status(409).json({ error: "That user ID already exists." });
      if (!input.pin) return res.status(400).json({ error: "A 4–12 digit PIN is required." });
      const user: UserProfile = {
        id, name: input.name, phoneNumber: input.phoneNumber || undefined,
        workspaceRoot: path.resolve(input.workspaceRoot), allowedCallers: [...new Set(input.allowedCallers)],
        pinHash: hashPin(input.pin), notifyChannel: input.notifyChannel, notifyTo: input.notifyTo || undefined,
        model: input.model, enabled: input.enabled, createdAt: new Date().toISOString()
      };
      store.putUser(user);
      res.status(201).json({ user: publicUser(user) });
    } catch (error) { next(error); }
  });
  app.put("/api/users/:id", async (req, res, next) => {
    try {
      const existing = store.getUser(req.params.id);
      if (!existing) return res.status(404).json({ error: "User not found." });
      const input = userInput.omit({ id: true }).parse(req.body);
      const user: UserProfile = {
        ...existing, name: input.name, phoneNumber: input.phoneNumber || undefined,
        workspaceRoot: path.resolve(input.workspaceRoot), allowedCallers: [...new Set(input.allowedCallers)],
        pinHash: input.pin ? hashPin(input.pin) : existing.pinHash,
        notifyChannel: input.notifyChannel, notifyTo: input.notifyTo || undefined,
        model: input.model, enabled: input.enabled
      };
      store.putUser(user);
      res.json({ user: publicUser(user) });
    } catch (error) { next(error); }
  });
  app.delete("/api/users/:id", (req, res) => {
    const user = store.getUser(req.params.id);
    if (!user) return res.status(404).json({ error: "User not found." });
    user.enabled = false;
    store.putUser(user);
    res.json({ user: publicUser(user), message: "User disabled; history was preserved." });
  });
  app.post("/api/users/quick-onboard", async (req, res, next) => {
    if (userProvisioning) return res.status(409).json({ error: "Another user is already being provisioned. Wait a moment and try again." });
    userProvisioning = true;
    try {
      const input = quickUserInput.parse(req.body);
      const id = input.id ?? input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);
      const existing = id ? store.getUser(id) : undefined;
      if (existing?.provisioningRequestId === input.requestId && existing.phoneNumber) return res.json({ user: publicUser(existing), phoneNumber: existing.phoneNumber, purchased: false, webhookConfigured: true, existing: true, message: "This onboarding request was already completed." });
      if (!id || existing) return res.status(409).json({ error: "That user ID already exists." });
      if (!input.pin) return res.status(400).json({ error: "A 4–12 digit PIN is required." });
      const workspaceRoot = path.resolve(input.workspaceRoot);
      try { await access(workspaceRoot, constants.R_OK | constants.W_OK); }
      catch { return res.status(400).json({ error: "The selected workspace must exist and be readable and writable on this Mac." }); }
      const managedState = desktopRuntime?.state();
      const managedMode = managedState?.phoneMode === "managed";
      if (managedMode) {
        const managed = desktopRuntime?.managedConfiguration?.();
        if (!managed?.controlPlaneUrl || !managed.deviceId || !managed.deviceToken) return res.status(503).json({ error: "The managed DialDo service is not configured for this installation." });
        const credential = `${managed.deviceId}.${managed.deviceToken}`;
        const deviceResponse = await fetch(`${managed.controlPlaneUrl.replace(/\/$/, "")}/v1/device`, {
          headers: { authorization: `Bearer ${credential}` }, signal: AbortSignal.timeout(15_000)
        });
        if (!deviceResponse.ok) {
          if (!input.enrollmentCode) return res.status(401).json({ error: "Sign in with Google before claiming your DialDo number." });
          const enrollResponse = await fetch(`${managed.controlPlaneUrl.replace(/\/$/, "")}/v1/enroll`, {
            method: "POST", headers: { "content-type": "application/json", "x-enrollment-code": input.enrollmentCode },
            body: JSON.stringify({ deviceId: managed.deviceId, deviceToken: managed.deviceToken, label: input.name }), signal: AbortSignal.timeout(30_000)
          });
          if (!enrollResponse.ok) {
            const body = await enrollResponse.json().catch(() => ({})) as { error?: string };
            return res.status(enrollResponse.status).json({ error: body.error || `Enrollment failed (${enrollResponse.status}).` });
          }
        }
        const claimResponse = await fetch(`${managed.controlPlaneUrl.replace(/\/$/, "")}/v1/claim-number`, {
          method: "POST", headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" },
          body: JSON.stringify({ areaCode: input.areaCode, acceptCharges: true }), signal: AbortSignal.timeout(60_000)
        });
        const claim = await claimResponse.json().catch(() => ({})) as { error?: string; phoneNumber?: string; purchased?: boolean; existing?: boolean; billing?: Record<string, unknown> };
        if (!claimResponse.ok || !claim.phoneNumber) return res.status(claimResponse.status).json({ error: claim.error || `Number assignment failed (${claimResponse.status}).`, ...(claim.billing ? { billing: claim.billing } : {}) });
        const user: UserProfile = {
          id, name: input.name, phoneNumber: claim.phoneNumber, workspaceRoot,
          allowedCallers: [...new Set(input.allowedCallers)], pinHash: hashPin(input.pin),
          notifyChannel: input.notifyChannel, notifyTo: input.notifyTo || undefined,
          model: input.model, enabled: true, createdAt: new Date().toISOString(), provisioningRequestId: input.requestId
        };
        store.putUser(user);
        return res.status(201).json({
          user: publicUser(user), phoneNumber: claim.phoneNumber, purchased: Boolean(claim.purchased), webhookConfigured: true,
          existing: Boolean(claim.existing), message: "The Mac was enrolled and its personal number is connected through the managed gateway."
        });
      }
      const desktopTwilio = desktopRuntime?.twilioConfiguration?.();
      const accountSid = desktopTwilio?.accountSid || appConfig.twilio.accountSid;
      const authToken = desktopTwilio?.authToken || appConfig.twilio.authToken;
      const publicBaseUrl = desktopTwilio?.publicBaseUrl || appConfig.publicBaseUrl;
      if (!accountSid || !authToken || !publicBaseUrl) return res.status(503).json({ error: "Configure Twilio and the stable public tunnel before onboarding a phone user." });
      const inventory = createPhoneInventory(accountSid, authToken);
      const assignedNumbers = store.listUsers().map((user) => user.phoneNumber).filter((number): number is string => Boolean(number));
      const allocated = await provisionDedicatedNumber(inventory, { areaCode: input.areaCode, assignedNumbers, publicBaseUrl });
      const user: UserProfile = {
        id, name: input.name, phoneNumber: allocated.phoneNumber, workspaceRoot,
        allowedCallers: [...new Set(input.allowedCallers)], pinHash: hashPin(input.pin),
        notifyChannel: input.notifyChannel, notifyTo: input.notifyTo || undefined,
        model: input.model, enabled: true, createdAt: new Date().toISOString(), provisioningRequestId: input.requestId
      };
      try { store.putUser(user); }
      catch (error) {
        if (allocated.purchased) await inventory.release(allocated.sid).catch((releaseError) => logger.error({ err: releaseError, sid: allocated.sid }, "failed to release number after profile creation error"));
        throw error;
      }
      res.status(201).json({
        user: publicUser(user), phoneNumber: allocated.phoneNumber, purchased: allocated.purchased,
        webhookConfigured: true, message: allocated.purchased ? "The number was purchased, connected, and assigned." : "An unassigned owned number was connected and assigned."
      });
    } catch (error) { next(error); }
    finally { userProvisioning = false; }
  });
  app.get("/api/twilio/numbers", async (req, res, next) => {
    try {
      const { accountSid, authToken } = appConfig.twilio;
      if (!accountSid || !authToken) return res.status(503).json({ error: "Twilio credentials are not configured." });
      const areaCode = req.query.areaCode ? Number(req.query.areaCode) : undefined;
      if (areaCode !== undefined && (!Number.isInteger(areaCode) || areaCode < 200 || areaCode > 999)) return res.status(400).json({ error: "Enter a valid three-digit US area code." });
      const rows = await twilio(accountSid, authToken).availablePhoneNumbers("US").local.list({ areaCode, voiceEnabled: true, smsEnabled: true, limit: 10 });
      res.json({ numbers: rows.map((row) => ({ phoneNumber: row.phoneNumber, locality: row.locality, region: row.region, capabilities: row.capabilities })) });
    } catch (error) { next(error); }
  });
  app.get("/api/twilio/owned", async (_req, res, next) => {
    try {
      const { accountSid, authToken } = appConfig.twilio;
      if (!accountSid || !authToken) return res.status(503).json({ error: "Twilio credentials are not configured." });
      const rows = await twilio(accountSid, authToken).incomingPhoneNumbers.list({ limit: 100 });
      res.json({ numbers: rows.map((row) => ({
        phoneNumber: row.phoneNumber, voice: Boolean(row.capabilities?.voice), sms: Boolean(row.capabilities?.sms),
        webhookConfigured: row.voiceUrl === `${appConfig.publicBaseUrl}/twilio/voice`
      })) });
    } catch (error) { next(error); }
  });
  app.post("/api/twilio/assign", async (req, res, next) => {
    try {
      const { accountSid, authToken } = appConfig.twilio;
      if (!accountSid || !authToken) return res.status(503).json({ error: "Twilio credentials are not configured." });
      const user = store.getUser(String(req.body.userId ?? ""));
      const phoneNumber = String(req.body.phoneNumber ?? "");
      if (!user || !e164.test(phoneNumber)) return res.status(400).json({ error: "A valid user and E.164 phone number are required." });
      const client = twilio(accountSid, authToken);
      const rows = await client.incomingPhoneNumbers.list({ phoneNumber, limit: 1 });
      const owned = rows[0];
      if (!owned) return res.status(404).json({ error: "That number is not owned by this Twilio account." });
      if (!owned.capabilities?.voice) return res.status(400).json({ error: "That number is not voice-capable." });
      if (appConfig.publicBaseUrl) await owned.update({ voiceUrl: `${appConfig.publicBaseUrl}/twilio/voice`, voiceMethod: "POST" });
      user.phoneNumber = owned.phoneNumber;
      store.putUser(user);
      res.json({ user: publicUser(user), phoneNumber: owned.phoneNumber, webhookConfigured: Boolean(appConfig.publicBaseUrl) });
    } catch (error) { next(error); }
  });
  app.post("/api/twilio/purchase", async (req, res, next) => {
    try {
      const { accountSid, authToken } = appConfig.twilio;
      if (!accountSid || !authToken || !appConfig.publicBaseUrl) return res.status(503).json({ error: "Twilio credentials and PUBLIC_BASE_URL are required." });
      const user = store.getUser(String(req.body.userId ?? ""));
      const phoneNumber = String(req.body.phoneNumber ?? "");
      if (!user || !e164.test(phoneNumber)) return res.status(400).json({ error: "A valid user and E.164 phone number are required." });
      if (req.body.confirm !== "PURCHASE") return res.status(400).json({ error: "Purchase confirmation is required." });
      const bought = await twilio(accountSid, authToken).incomingPhoneNumbers.create({
        phoneNumber, voiceUrl: `${appConfig.publicBaseUrl}/twilio/voice`, voiceMethod: "POST"
      });
      user.phoneNumber = bought.phoneNumber;
      store.putUser(user);
      res.status(201).json({ user: publicUser(user), phoneNumber: bought.phoneNumber });
    } catch (error) { next(error); }
  });
  app.post("/api/simulate", async (req, res, next) => {
    try {
      let task = req.body.taskId ? store.get(String(req.body.taskId)) : undefined;
      if (!task) {
        const user = req.body.userId ? store.getUser(String(req.body.userId)) : store.listUsers()[0];
        task = await orchestrator.start(`DEMO-${Date.now()}`, String(req.body.caller ?? user?.allowedCallers[0] ?? "+15555550123"), user?.phoneNumber ?? "");
      }
      const speech = await orchestrator.handle(task, String(req.body.text ?? ""));
      res.json({ task, speech });
    } catch (error) { next(error); }
  });
  app.post("/twilio/voice", (req, res) => {
    if (!validateTwilioRequest(req, appConfig)) return res.status(403).send("Invalid signature");
    const calledNumber = String(req.body.To ?? "");
    const user = store.getUserByPhone(calledNumber);
    const pinRequired = user ? Boolean(user.pinHash) : appConfig.requirePin && Boolean(appConfig.pairingPin);
    const xml = appConfig.phoneMode === "twilio-media"
      ? mediaVoiceXml(appConfig, String(req.body.From ?? "unknown"), calledNumber, pinRequired)
      : voiceXml(appConfig, pinRequired);
    res.type("text/xml").send(xml);
  });
  app.post("/twilio/complete", (req, res) => {
    if (!validateTwilioRequest(req, appConfig)) return res.status(403).send("Invalid signature");
    let speech = "";
    try {
      const handoff = JSON.parse(String(req.body.HandoffData ?? req.body.handoffData ?? "{}")) as { speech?: unknown };
      speech = typeof handoff.speech === "string" ? handoff.speech : "";
    } catch { /* finish silently when no valid handoff payload exists */ }
    return res.type("text/xml").send(completionVoiceXml(speech));
  });
  app.get("/auth/google/start", localOnly, async (req, res) => {
    try {
      const userId = String(req.query.user ?? "");
      if (!store.getUser(userId)) return res.status(404).type("html").send(googleResultPage("Profile not found", "Return to DialDo and select a valid profile.", false));
      res.redirect(await google.authorizationUrl(userId));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Google could not be opened.";
      return res.status(Number((error as { statusCode?: number }).statusCode ?? 500)).type("html").send(googleResultPage("Could not connect Google", message, false));
    }
  });
  app.get("/auth/google/callback", localOnly, async (req, res) => {
    try {
      if (!req.query.code || !req.query.state) return res.status(400).type("html").send(googleResultPage("Connection canceled", "No Google access was granted. Return to DialDo and try again when ready.", false));
      const userId = await google.completeAuthorization(String(req.query.code ?? ""), String(req.query.state ?? ""));
      return res.type("html").send(googleResultPage("Google tools connected", `Profile ${userId} can now use Gmail, Calendar, and app-created Drive files. Return to DialDo.`, true));
    } catch (error) {
      const message = error instanceof Error ? error.message : "Google access could not be completed.";
      return res.status(400).type("html").send(googleResultPage("Could not connect Google", message, false));
    }
  });

  const voiceWss = new WebSocketServer({ noServer: true });
  const mediaWss = new WebSocketServer({ noServer: true });
  const uiWss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const pathname = new URL(request.url ?? "/", "http://localhost").pathname;
    const signature = request.headers["x-twilio-signature"] as string | undefined;
    if (pathname === "/voice-stream" && validateTwilioWebSocket(signature, appConfig, pathname)) voiceWss.handleUpgrade(request, socket, head, (ws) => voiceWss.emit("connection", ws, request));
    else if (pathname === "/media-stream" && validateTwilioWebSocket(signature, appConfig, pathname)) mediaWss.handleUpgrade(request, socket, head, (ws) => mediaWss.emit("connection", ws, request));
    else if (pathname === "/events" && !request.headers["cf-connecting-ip"] && !request.headers["x-forwarded-for"]) uiWss.handleUpgrade(request, socket, head, (ws) => uiWss.emit("connection", ws, request));
    else socket.destroy();
  });
  uiWss.on("connection", (ws) => { uiClients.add(ws); ws.on("close", () => uiClients.delete(ws)); });
  store.on("change", (task) => {
    const payload = JSON.stringify({ type: "task", task });
    for (const ws of uiClients) if (ws.readyState === WebSocket.OPEN) ws.send(payload);
  });
  voiceWss.on("connection", (ws) => {
    let taskId: string | undefined;
    ws.on("message", async (raw) => {
      try {
        const message = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (message.type === "setup") {
          const task = await orchestrator.start(String(message.callSid), String(message.from), String(message.to ?? ""));
          taskId = task.id;
        } else if (message.type === "prompt" && message.last === true && taskId) {
          const task = store.get(taskId);
          if (!task) return;
          const speech = await orchestrator.handle(task, String(message.voicePrompt ?? ""));
          ws.send(JSON.stringify(conversationRelayResponse(task, speech)));
        }
      } catch (error) {
        logger.error({ err: error, taskId }, "conversation relay turn failed");
        const task = taskId ? store.get(taskId) : undefined;
        if (task) { task.status = "failed"; task.error = "The phone turn failed unexpectedly."; await store.put(task); }
        ws.send(JSON.stringify({ type: "end", handoffData: JSON.stringify({ reasonCode: "task-failed", speech: "Sorry, that failed." }) }));
      }
    });
  });
  mediaWss.on("connection", (ws) => {
    const session = new MediaSession(ws, store, orchestrator, speech);
    ws.on("message", (raw) => {
      void session.onMessage(JSON.parse(raw.toString()) as Record<string, unknown>)
        .catch((error) => logger.error({ err: error }, "media websocket message failed"));
    });
  });
  app.use((req, res) => res.status(404).json({ error: "Endpoint not found." }));
  app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") });
    const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status >= 500) logger.error({ err: error }, "local request failed");
    res.status(status).json({ error: status >= 500 ? "DialDo could not complete this request." : error.message });
  });
  return { app, server, store, tools, relay };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const created = await createApp();
  created.server.listen(config.port, "127.0.0.1", () => {
    created.relay?.start();
    logger.info({ url: `http://127.0.0.1:${config.port}` }, "DialDo listening");
  });
}
