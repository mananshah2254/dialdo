import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import express from "express";
import twilio from "twilio";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import { ControlPlaneStore } from "./control-plane-store.js";
import { billingEntitlement, billingStatus, checkoutBillingAccount, createCheckoutSession, createPortalSession, hasManageableSubscription, subscriptionPeriodEnd, verifyStripeWebhook, type BillingConfig } from "./billing.js";
import { logger } from "./logger.js";

const environmentSchema = z.object({
  PORT: z.coerce.number().default(8080),
  CONTROL_PLANE_PUBLIC_URL: z.string().url(),
  CONTROL_PLANE_DATA_DIR: z.string().default("./control-plane-data"),
  CONTROL_PLANE_ENROLLMENT_CODE: z.string().min(12),
  CONTROL_PLANE_AI_RPM: z.coerce.number().int().min(1).max(600).default(60),
  CONTROL_PLANE_MAX_CALL_SECONDS: z.coerce.number().int().min(60).max(7200).default(900),
  BILLING_ENABLED: z.enum(["true", "false"]).default("true"),
  BILLING_FREE_UNTIL: z.coerce.date().default(new Date("2026-08-16T05:00:00.000Z")),
  BILLING_MONTHLY_PRICE_CENTS: z.coerce.number().int().min(50).default(499),
  BILLING_CURRENCY: z.string().length(3).default("usd"),
  BILLING_GRACE_DAYS: z.coerce.number().int().min(0).max(30).default(3),
  BILLING_MAX_AI_REQUESTS: z.coerce.number().int().min(1).default(1000),
  BILLING_MAX_SMS_MESSAGES: z.coerce.number().int().min(1).default(50),
  BILLING_MAX_CALL_MINUTES: z.coerce.number().int().min(1).default(60),
  STRIPE_SECRET_KEY: z.string().startsWith("sk_").optional(),
  STRIPE_PRICE_ID: z.string().startsWith("price_").optional(),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith("whsec_").optional(),
  TWILIO_ACCOUNT_SID: z.string().startsWith("AC"),
  TWILIO_AUTH_TOKEN: z.string().min(16),
  TWILIO_WEBHOOK_AUTH_TOKEN: z.string().min(16).optional(),
  OPENAI_API_KEY: z.string().startsWith("sk-")
});

export type ControlPlaneOptions = z.infer<typeof environmentSchema>;
type CallConnection = { ws: WebSocket; deviceId: string; timer: NodeJS.Timeout; startedAt: number };

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(value: string | undefined) { return value?.replace(/^Bearer\s+/i, ""); }
function wsBase(publicUrl: string) { return publicUrl.replace(/^http/i, "ws").replace(/\/$/, ""); }
function xmlEscape(value: string) { return value.replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!); }
function areaCodeOf(phone: string) { const digits = phone.replace(/\D/g, ""); return digits.length === 11 && digits.startsWith("1") ? digits.slice(1, 4) : ""; }

export async function createControlPlane(rawOptions: NodeJS.ProcessEnv | ControlPlaneOptions = process.env) {
  const options = environmentSchema.parse(rawOptions);
  const publicUrl = options.CONTROL_PLANE_PUBLIC_URL.replace(/\/$/, "");
  const store = new ControlPlaneStore(path.resolve(options.CONTROL_PLANE_DATA_DIR)); await store.load();
  const billing: BillingConfig = {
    enabled: options.BILLING_ENABLED === "true", freeUntil: options.BILLING_FREE_UNTIL,
    monthlyPriceCents: options.BILLING_MONTHLY_PRICE_CENTS, currency: options.BILLING_CURRENCY,
    graceDays: options.BILLING_GRACE_DAYS, maxAiRequests: options.BILLING_MAX_AI_REQUESTS,
    maxSmsMessages: options.BILLING_MAX_SMS_MESSAGES, maxCallMinutes: options.BILLING_MAX_CALL_MINUTES,
    stripeSecretKey: options.STRIPE_SECRET_KEY, stripePriceId: options.STRIPE_PRICE_ID,
    stripeWebhookSecret: options.STRIPE_WEBHOOK_SECRET, publicUrl
  };
  const client = twilio(options.TWILIO_ACCOUNT_SID, options.TWILIO_AUTH_TOKEN);
  const app = express(); const server = createServer(app);
  const devices = new Map<string, WebSocket>(); const calls = new Map<string, CallConnection>();
  const requestTimes = new Map<string, number[]>();
  const messageTimes = new Map<string, number[]>();
  const enrollmentFailures = new Map<string, number[]>();
  let claimQueue = Promise.resolve();
  const serializeClaim = <T>(work: () => Promise<T>) => {
    const result = claimQueue.then(work, work);
    claimQueue = result.then(() => undefined, () => undefined);
    return result;
  };
  const artifactFolder = path.join(path.resolve(options.CONTROL_PLANE_DATA_DIR), "artifacts");

  const entitlementFor = (deviceId: string) => billingEntitlement(store.getBillingAccount(deviceId), billing);
  const billingPayload = (deviceId: string) => billingStatus(store.getBillingAccount(deviceId), store.getMonthlyUsage(deviceId), billing);
  const requireEntitlement = (deviceId: string, res: express.Response) => {
    const entitlement = entitlementFor(deviceId);
    if (entitlement.allowed) return true;
    res.status(402).json({ error: entitlement.message, billing: billingPayload(deviceId) });
    return false;
  };

  app.get("/health", (_req, res) => res.json({
    ok: true,
    billingConfigured: Boolean(billing.stripeSecretKey && billing.stripePriceId && billing.stripeWebhookSecret),
    ...(process.env.RAILWAY_GIT_COMMIT_SHA ? { revision: process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7) } : {})
  }));

  app.post("/v1/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !verifyStripeWebhook(req.body, req.header("stripe-signature"), billing.stripeWebhookSecret)) return res.status(400).send("Invalid webhook signature");
    try {
      const event = JSON.parse(req.body.toString("utf8")) as { id?: string; type?: string; created?: number; data?: { object?: Record<string, unknown> } };
      if (!event.id || !event.type || !event.data?.object) return res.status(400).send("Invalid webhook event");
      if (store.hasBillingEvent(event.id)) return res.json({ received: true, duplicate: true });
      const object = event.data.object;
      if (event.type === "checkout.session.completed") {
        const deviceId = String(object.client_reference_id ?? (object.metadata as Record<string, unknown> | undefined)?.deviceId ?? "");
        if (store.getDevice(deviceId)) store.upsertBillingAccount(checkoutBillingAccount(store.getBillingAccount(deviceId), {
          deviceId, customerId: typeof object.customer === "string" ? object.customer : undefined,
          subscriptionId: typeof object.subscription === "string" ? object.subscription : undefined,
          email: String((object.customer_details as Record<string, unknown> | undefined)?.email ?? "") || undefined
        }));
      } else if (event.type.startsWith("customer.subscription.")) {
        const customerId = typeof object.customer === "string" ? object.customer : undefined;
        const subscriptionId = typeof object.id === "string" ? object.id : undefined;
        const metadataDevice = String((object.metadata as Record<string, unknown> | undefined)?.deviceId ?? "");
        const deviceId = (metadataDevice && store.getDevice(metadataDevice) ? metadataDevice : store.findBillingAccount({ customerId, subscriptionId })?.deviceId) ?? "";
        if (deviceId) store.upsertBillingAccount({
          deviceId, customerId, subscriptionId, status: event.type.endsWith(".deleted") ? "canceled" : String(object.status ?? "inactive"),
          currentPeriodEnd: subscriptionPeriodEnd(object), cancelAtPeriodEnd: Boolean(object.cancel_at_period_end),
          stripeEventCreated: Number.isFinite(Number(event.created)) ? Number(event.created) : undefined
        });
      }
      store.recordBillingEvent(event.id, event.type);
      return res.json({ received: true });
    } catch (error) {
      logger.error({ err: error }, "Stripe webhook processing failed");
      return res.status(400).send("Invalid webhook payload");
    }
  });

  app.get("/billing/success", (_req, res) => res.type("html").send("<!doctype html><meta charset=utf-8><title>DialDo activated</title><style>body{font:18px system-ui;background:#07100d;color:#eafff4;display:grid;place-items:center;min-height:100vh}main{max-width:560px;padding:40px;text-align:center}h1{color:#baff31}</style><main><h1>DialDo is activated</h1><p>Your subscription is ready. Return to the DialDo app and continue setup.</p></main>"));
  app.get("/billing/cancel", (_req, res) => res.type("html").send("<!doctype html><meta charset=utf-8><title>Checkout canceled</title><style>body{font:18px system-ui;background:#07100d;color:#eafff4;display:grid;place-items:center;min-height:100vh}main{max-width:560px;padding:40px;text-align:center}</style><main><h1>Checkout canceled</h1><p>No payment was made. Return to DialDo whenever you are ready.</p></main>"));

  app.get("/public-artifacts/:name", async (req, res) => {
    if (!/^[a-f0-9]{64}\.(?:png|jpg|jpeg)$/.test(req.params.name)) return res.status(404).send("Not found");
    const file = path.join(artifactFolder, req.params.name);
    try { if (Date.now() - (await stat(file)).mtimeMs > 60 * 60_000) { await rm(file, { force: true }); return res.status(404).send("Not found"); } }
    catch { return res.status(404).send("Not found"); }
    res.setHeader("Cache-Control", "private, max-age=300"); res.setHeader("X-Content-Type-Options", "nosniff"); return res.sendFile(file);
  });

  app.post("/v1/artifacts", express.raw({ type: ["image/png", "image/jpeg"], limit: "10mb" }), async (req, res) => {
    const deviceId = store.authenticate(bearer(req.header("authorization"))); if (!deviceId) return res.status(401).json({ error: "Invalid device credential." });
    if (!requireEntitlement(deviceId, res)) return;
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: "An image is required." });
    await mkdir(artifactFolder, { recursive: true, mode: 0o700 });
    const now = Date.now();
    for (const entry of await readdir(artifactFolder, { withFileTypes: true })) {
      if (!entry.isFile()) continue; const file = path.join(artifactFolder, entry.name);
      try { if (now - (await stat(file)).mtimeMs > 60 * 60_000) await rm(file, { force: true }); } catch { /* best effort */ }
    }
    const extension = req.header("content-type") === "image/png" ? ".png" : ".jpg"; const name = `${randomBytes(32).toString("hex")}${extension}`;
    await writeFile(path.join(artifactFolder, name), req.body, { mode: 0o600 });
    return res.status(201).json({ url: `${publicUrl}/public-artifacts/${name}` });
  });

  app.post(["/v1/openai/responses", "/v1/openai/audio/transcriptions", "/v1/openai/audio/speech"], express.raw({ type: () => true, limit: "50mb" }), async (req, res) => {
    const deviceId = store.authenticate(bearer(req.header("authorization")));
    if (!deviceId) return res.status(401).json({ error: "Invalid device credential." });
    if (!requireEntitlement(deviceId, res)) return;
    const usage = store.getMonthlyUsage(deviceId);
    if (usage.aiRequests >= billing.maxAiRequests) return res.status(429).json({ error: "Monthly AI request allowance reached.", billing: billingPayload(deviceId) });
    const target = req.path.replace(/^\/v1\/openai\//, "");
    const now = Date.now(); const recent = (requestTimes.get(deviceId) ?? []).filter((time) => now - time < 60_000);
    if (recent.length >= options.CONTROL_PLANE_AI_RPM) return res.status(429).json({ error: "Device AI request limit reached. Try again shortly." });
    recent.push(now); requestTimes.set(deviceId, recent);
    store.incrementMonthlyUsage(deviceId, "ai_requests");
    try {
      let requestBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? "");
      if (target === "responses") {
        const payload = JSON.parse(requestBody.toString("utf8")) as Record<string, unknown>;
        const allowedModels = new Set(["gpt-5-nano", "gpt-5.4-nano", "gpt-5.4-mini", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol"]);
        if (!allowedModels.has(String(payload.model ?? ""))) return res.status(400).json({ error: "This model is not enabled for managed devices." });
        if (Array.isArray(payload.tools) && payload.tools.some((tool) => {
          const type = tool && typeof tool === "object" ? String((tool as Record<string, unknown>).type ?? "") : "";
          return !["function", "web_search"].includes(type);
        })) return res.status(400).json({ error: "A requested hosted tool is not enabled for managed devices." });
        payload.store = false; payload.background = false;
        payload.max_output_tokens = Math.min(8192, Math.max(64, Number(payload.max_output_tokens ?? 4096)));
        requestBody = Buffer.from(JSON.stringify(payload));
      } else if (target === "audio/speech") {
        const payload = JSON.parse(requestBody.toString("utf8")) as Record<string, unknown>;
        if (payload.model !== "tts-1") return res.status(400).json({ error: "This speech model is not enabled for managed devices." });
        if (String(payload.input ?? "").length > 4096) return res.status(400).json({ error: "Speech output is too long." });
      }
      const response = await fetch(`https://api.openai.com/v1/${target}`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.OPENAI_API_KEY}`, "content-type": req.header("content-type") ?? "application/octet-stream" },
        body: new Uint8Array(requestBody),
        signal: AbortSignal.timeout(target === "responses" ? 120_000 : 45_000)
      });
      res.status(response.status);
      for (const name of ["content-type", "openai-request-id", "x-request-id"]) { const value = response.headers.get(name); if (value) res.setHeader(name, value); }
      return res.send(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      logger.error({ err: error, deviceId, target }, "managed OpenAI proxy failed");
      return res.status(502).json({ error: "The managed AI service is temporarily unavailable." });
    }
  });

  app.use(express.urlencoded({ extended: false }));
  app.use(express.json({ limit: "256kb" }));

  app.post("/v1/enroll", (req, res) => {
    const source = req.header("cf-connecting-ip") || req.socket.remoteAddress || "unknown";
    const now = Date.now(); const recentFailures = (enrollmentFailures.get(source) ?? []).filter((time) => now - time < 60_000);
    if (recentFailures.length >= 5) return res.status(429).json({ error: "Too many invalid access-code attempts. Wait one minute and try again." });
    if (!safeEqual(req.header("x-enrollment-code") ?? "", options.CONTROL_PLANE_ENROLLMENT_CODE)) {
      recentFailures.push(now); enrollmentFailures.set(source, recentFailures);
      return res.status(403).json({ error: "Invalid access code." });
    }
    enrollmentFailures.delete(source);
    const input = z.object({ deviceId: z.string().uuid(), deviceToken: z.string().min(32).max(256), label: z.string().trim().min(1).max(100) }).parse(req.body);
    const device = store.enroll(input.deviceId, input.deviceToken, input.label);
    return res.status(201).json({ deviceId: device.id, enrolled: true });
  });

  const requireDevice: express.RequestHandler = (req, res, next) => {
    const id = store.authenticate(bearer(req.header("authorization")));
    if (!id) return res.status(401).json({ error: "Invalid device credential." });
    (req as express.Request & { deviceId?: string }).deviceId = id; next();
  };

  app.get("/v1/device", requireDevice, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    res.json({ device: store.getDevice(deviceId), number: store.getNumberForDevice(deviceId)?.phoneNumber, online: devices.get(deviceId)?.readyState === WebSocket.OPEN, billing: billingPayload(deviceId) });
  });

  app.get("/v1/billing", requireDevice, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    return res.json(billingPayload(deviceId));
  });

  app.post("/v1/billing/checkout", requireDevice, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      const input = z.object({ email: z.string().email().optional() }).parse(req.body ?? {});
      const account = store.getBillingAccount(deviceId);
      if (hasManageableSubscription(account)) return res.status(409).json({ error: "A subscription already exists. Use Manage billing instead." });
      return res.json(await createCheckoutSession(billing, { deviceId, account, email: input.email }));
    } catch (error) { next(error); }
  });

  app.post("/v1/billing/portal", requireDevice, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try { return res.json(await createPortalSession(billing, store.getBillingAccount(deviceId))); }
    catch (error) { next(error); }
  });

  app.post("/v1/twilio/messages", requireDevice, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      if (!requireEntitlement(deviceId, res)) return;
      if (store.getMonthlyUsage(deviceId).smsMessages >= billing.maxSmsMessages) return res.status(429).json({ error: "Monthly SMS allowance reached.", billing: billingPayload(deviceId) });
      const input = z.object({ to: z.string().regex(/^\+[1-9]\d{7,14}$/), body: z.string().trim().min(1).max(1500), mediaUrl: z.string().url().optional() }).parse(req.body);
      const number = store.getNumberForDevice(deviceId); if (!number) return res.status(409).json({ error: "This device has no assigned number." });
      if (input.mediaUrl && !input.mediaUrl.startsWith(`${publicUrl}/public-artifacts/`)) return res.status(400).json({ error: "Only managed DialDo artifacts may be attached." });
      const now = Date.now(); const recent = (messageTimes.get(deviceId) ?? []).filter((time) => now - time < 60_000);
      if (recent.length >= 10) return res.status(429).json({ error: "Device message limit reached. Try again shortly." });
      recent.push(now); messageTimes.set(deviceId, recent);
      store.incrementMonthlyUsage(deviceId, "sms_messages");
      const created = await client.messages.create({ from: number.phoneNumber, to: input.to, body: input.body, ...(input.mediaUrl ? { mediaUrl: [input.mediaUrl] } : {}) });
      return res.status(201).json({ sid: created.sid, status: created.status });
    } catch (error) { next(error); }
  });

  app.post("/v1/claim-number", requireDevice, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      if (!requireEntitlement(deviceId, res)) return;
      return await serializeClaim(async () => {
        const input = z.object({ areaCode: z.coerce.number().int().min(200).max(999), acceptCharges: z.literal(true) }).parse(req.body);
        const existing = store.getNumberForDevice(deviceId);
        if (existing) return res.json({ phoneNumber: existing.phoneNumber, purchased: false, existing: true });
        const voiceUrl = `${publicUrl}/twilio/voice`; const assigned = new Set(store.listAssignedNumbers());
        const owned = await client.incomingPhoneNumbers.list({ limit: 100 });
        const safeOwned = owned.filter((number) => {
          const voiceRouteIsFreeOrOurs = (!number.voiceUrl || number.voiceUrl === voiceUrl) && !number.voiceApplicationSid && !number.trunkSid;
          const smsRouteIsFree = !number.smsUrl && !number.smsApplicationSid;
          return Boolean(number.capabilities?.voice && number.capabilities?.sms) && !assigned.has(number.phoneNumber) && voiceRouteIsFreeOrOurs && smsRouteIsFree;
        });
        const reusable = safeOwned.find((number) => areaCodeOf(number.phoneNumber) === String(input.areaCode)) ?? safeOwned[0];
        let sid: string; let phoneNumber: string; let purchased = false;
        if (reusable) {
          await client.incomingPhoneNumbers(reusable.sid).update({ voiceUrl, voiceMethod: "POST" });
          sid = reusable.sid; phoneNumber = reusable.phoneNumber;
        } else {
          const preferred = await client.availablePhoneNumbers("US").local.list({ areaCode: input.areaCode, voiceEnabled: true, smsEnabled: true, limit: 1 });
          const available = preferred[0] ? preferred : await client.availablePhoneNumbers("US").local.list({ voiceEnabled: true, smsEnabled: true, limit: 1 });
          if (!available[0]) return res.status(404).json({ error: "No voice/SMS number is currently available. Try again later." });
          const bought = await client.incomingPhoneNumbers.create({ phoneNumber: available[0].phoneNumber, voiceUrl, voiceMethod: "POST" });
          sid = bought.sid; phoneNumber = bought.phoneNumber; purchased = true;
        }
        try {
          store.assignNumber({ phoneNumber, twilioSid: sid, deviceId, routeToken: randomBytes(32).toString("hex") });
        } catch (error) {
          if (purchased) await client.incomingPhoneNumbers(sid).remove().catch(() => undefined);
          throw error;
        }
        return res.status(201).json({ phoneNumber, purchased, existing: false });
      });
    } catch (error) { next(error); }
  });

  app.post("/twilio/voice", (req, res) => {
    const signature = req.header("x-twilio-signature") ?? "";
    const valid = twilio.validateRequest(options.TWILIO_WEBHOOK_AUTH_TOKEN ?? options.TWILIO_AUTH_TOKEN, signature, `${publicUrl}${req.originalUrl}`, req.body as Record<string, string>);
    if (!valid) return res.status(403).send("Invalid signature");
    const caller = String(req.body.From ?? "unknown"); const phone = String(req.body.To ?? ""); const route = store.getNumberByPhone(phone);
    if (!route) return res.type("text/xml").send("<Response><Say>This number is not assigned.</Say><Hangup/></Response>");
    if (!entitlementFor(route.deviceId).allowed) return res.type("text/xml").send("<Response><Say>Your DialDo subscription needs attention. Open the app to reactivate service.</Say><Hangup/></Response>");
    const usage = store.getMonthlyUsage(route.deviceId);
    if (usage.callSeconds >= billing.maxCallMinutes * 60) return res.type("text/xml").send("<Response><Say>Your monthly calling allowance has been reached. Open the app for details.</Say><Hangup/></Response>");
    if (devices.get(route.deviceId)?.readyState !== WebSocket.OPEN) return res.type("text/xml").send("<Response><Say>Your DialDo Mac is offline. Please try again when it is awake and connected.</Say><Hangup/></Response>");
    const stream = `${wsBase(publicUrl)}/media-stream/${route.routeToken}`;
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>Automated assistant. Say your PIN.</Say><Connect><Stream url="${xmlEscape(stream)}"><Parameter name="caller" value="${xmlEscape(caller)}"/><Parameter name="calledNumber" value="${xmlEscape(phone)}"/></Stream></Connect><Hangup/></Response>`);
  });

  app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") });
    return res.status(error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500).json({ error: error.message });
  });

  const deviceWss = new WebSocketServer({ noServer: true }); const mediaWss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", publicUrl); const credential = bearer(request.headers.authorization);
    if (url.pathname === "/v1/device-relay") {
      const deviceId = store.authenticate(credential);
      if (!deviceId) return socket.destroy();
      return deviceWss.handleUpgrade(request, socket, head, (ws) => deviceWss.emit("connection", ws, request, deviceId));
    }
    const match = url.pathname.match(/^\/media-stream\/([a-f0-9]{64})$/);
    if (!match) return socket.destroy();
    const route = store.getNumberByRoute(match[1]!); if (!route || !entitlementFor(route.deviceId).allowed || devices.get(route.deviceId)?.readyState !== WebSocket.OPEN) return socket.destroy();
    if (store.getMonthlyUsage(route.deviceId).callSeconds >= billing.maxCallMinutes * 60) return socket.destroy();
    if ([...calls.values()].some((call) => call.deviceId === route.deviceId)) return socket.destroy();
    const signature = String(request.headers["x-twilio-signature"] ?? "");
    const valid = twilio.validateRequest(options.TWILIO_WEBHOOK_AUTH_TOKEN ?? options.TWILIO_AUTH_TOKEN, signature, `${wsBase(publicUrl)}${url.pathname}`, {});
    if (!valid) return socket.destroy();
    return mediaWss.handleUpgrade(request, socket, head, (ws) => mediaWss.emit("connection", ws, request, route.deviceId));
  });

  deviceWss.on("connection", (ws: WebSocket, _request: unknown, deviceId: string) => {
    const previous = devices.get(deviceId); if (previous?.readyState === WebSocket.OPEN) previous.close(1012, "Replaced by a newer device connection");
    devices.set(deviceId, ws); store.touch(deviceId);
    ws.send(JSON.stringify({ type: "ready" }));
    ws.on("message", (raw: import("ws").RawData) => {
      try {
        const message = JSON.parse(raw.toString()) as { type?: string; callId?: string; frame?: string; code?: number; reason?: string };
        if (message.type === "heartbeat") return store.touch(deviceId);
        if (message.type === "call_end" && message.callId) {
          const call = calls.get(message.callId);
          if (call?.deviceId === deviceId && call.ws.readyState === WebSocket.OPEN) call.ws.close(1000, String(message.reason ?? "Task finished").slice(0, 120));
          return;
        }
        if (message.type !== "call_frame" || !message.callId || typeof message.frame !== "string") return;
        const call = calls.get(message.callId); if (call?.deviceId === deviceId && call.ws.readyState === WebSocket.OPEN) call.ws.send(message.frame);
      } catch { /* ignore malformed device frames */ }
    });
    ws.on("close", () => {
      if (devices.get(deviceId) === ws) devices.delete(deviceId);
      for (const [callId, call] of calls) if (call.deviceId === deviceId) { clearTimeout(call.timer); call.ws.close(1012, "Device disconnected"); calls.delete(callId); }
    });
  });

  mediaWss.on("connection", (ws: WebSocket, _request: unknown, deviceId: string) => {
    const device = devices.get(deviceId); if (!device || device.readyState !== WebSocket.OPEN) return ws.close(1013, "Device offline");
    const callId = randomBytes(16).toString("hex");
    const remainingSeconds = Math.max(1, billing.maxCallMinutes * 60 - store.getMonthlyUsage(deviceId).callSeconds);
    const allowedSeconds = Math.min(options.CONTROL_PLANE_MAX_CALL_SECONDS, remainingSeconds);
    const startedAt = Date.now();
    const timer = setTimeout(() => ws.close(1000, "Maximum call duration reached"), allowedSeconds * 1000);
    calls.set(callId, { ws, deviceId, timer, startedAt }); device.send(JSON.stringify({ type: "call_open", callId }));
    ws.on("message", (raw: import("ws").RawData) => { if (device.readyState === WebSocket.OPEN) device.send(JSON.stringify({ type: "call_frame", callId, frame: raw.toString() })); });
    ws.on("close", () => {
      clearTimeout(timer); calls.delete(callId);
      store.incrementMonthlyUsage(deviceId, "call_seconds", Math.max(1, Math.ceil((Date.now() - startedAt) / 1000)));
      if (device.readyState === WebSocket.OPEN) device.send(JSON.stringify({ type: "call_close", callId }));
    });
  });

  return { app, server, store, devices, calls, options };
}

if (process.argv[1] && new URL(import.meta.url).pathname === path.resolve(process.argv[1])) {
  const created = await createControlPlane();
  created.server.listen(created.options.PORT, "0.0.0.0", () => logger.info({ port: created.options.PORT }, "DialDo control plane listening"));
}
