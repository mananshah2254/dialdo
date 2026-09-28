import { createServer } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import express from "express";
import twilio from "twilio";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";
import {
  completeGoogleSignIn,
  completeGoogleWorkspaceAuthorization,
  createGoogleSignIn,
  createGoogleWorkspaceAuthorization,
  refreshGoogleWorkspaceAccessToken,
  type GoogleAccountAuthConfig
} from "./account-auth.js";
import { ControlPlaneStore } from "./control-plane-store.js";
import { billingEntitlement, billingStatus, checkoutBillingAccount, createCheckoutSession, createPortalSession, formatMonthlyPrice, hasManageableSubscription, linkStripeCustomerToAccount, subscriptionPeriodEnd, verifyStripeWebhook, type BillingConfig } from "./billing.js";
import { logger } from "./logger.js";
import { estimateOpenAiCost } from "./cost.js";

const environmentSchema = z.object({
  PORT: z.coerce.number().default(8080),
  CONTROL_PLANE_PUBLIC_URL: z.string().url(),
  CONTROL_PLANE_DATA_DIR: z.string().default("./control-plane-data"),
  // Obsolete codes are accepted only so existing deployments can roll forward.
  // They never grant account access or enable legacy device enrollment.
  CONTROL_PLANE_ENROLLMENT_CODE: z.string().optional(),
  CONTROL_PLANE_ACCESS_CODE: z.string().optional(),
  CONTROL_PLANE_AI_RPM: z.coerce.number().int().min(1).max(600).default(60),
  CONTROL_PLANE_MAX_CALL_SECONDS: z.coerce.number().int().min(60).max(7200).default(900),
  BILLING_ENABLED: z.literal("true").default("true"),
  BILLING_FREE_UNTIL: z.coerce.date().default(new Date("2026-08-16T05:00:00.000Z")),
  BILLING_MONTHLY_PRICE_CENTS: z.coerce.number().pipe(z.literal(999)).default(999),
  BILLING_CURRENCY: z.literal("usd").default("usd"),
  BILLING_GRACE_DAYS: z.coerce.number().int().min(0).max(0).default(0),
  BILLING_MAX_AI_REQUESTS: z.coerce.number().int().min(1).default(1000),
  BILLING_MAX_AI_USD: z.coerce.number().positive().max(100).default(3),
  BILLING_MAX_SMS_MESSAGES: z.coerce.number().int().min(1).default(50),
  BILLING_MAX_CALL_MINUTES: z.coerce.number().int().min(1).default(60),
  STRIPE_SECRET_KEY: z.string().startsWith("sk_").optional(),
  STRIPE_PRICE_ID: z.string().startsWith("price_").optional(),
  STRIPE_WEBHOOK_SECRET: z.string().startsWith("whsec_").optional(),
  GOOGLE_AUTH_CLIENT_ID: z.string().endsWith(".apps.googleusercontent.com").optional(),
  GOOGLE_AUTH_CLIENT_SECRET: z.string().min(8).optional(),
  GOOGLE_AUTH_REDIRECT_URI: z.string().url().optional(),
  TWILIO_ACCOUNT_SID: z.string().startsWith("AC"),
  TWILIO_AUTH_TOKEN: z.string().min(16),
  TWILIO_WEBHOOK_AUTH_TOKEN: z.string().min(16).optional(),
  OPENAI_API_KEY: z.string().startsWith("sk-")
});

export type ControlPlaneOptions = z.infer<typeof environmentSchema>;
type CallConnection = { ws: WebSocket; deviceId: string; timer: NodeJS.Timeout; startedAt: number };
type WorkspaceAuthAttempt = {
  id: string;
  secret: string;
  state: string;
  deviceId: string;
  verifier: string;
  expiresAt: number;
  status: "pending" | "complete" | "failed";
  refreshToken?: string;
  email?: string;
  error?: string;
};

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left); const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function bearer(value: string | undefined) { return value?.replace(/^Bearer\s+/i, ""); }
function wsBase(publicUrl: string) { return publicUrl.replace(/^http/i, "ws").replace(/\/$/, ""); }
function xmlEscape(value: string) { return value.replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!); }
function areaCodeOf(phone: string) { const digits = phone.replace(/\D/g, ""); return digits.length === 11 && digits.startsWith("1") ? digits.slice(1, 4) : ""; }

function estimatedProxyCost(target: string, body: Buffer, contentType: string | undefined) {
  if (target === "responses") {
    try {
      const payload = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      const model = String(payload.model ?? "");
      const inputTokens = Math.ceil(JSON.stringify(payload).length / 4);
      const requestedOutput = Number(payload.max_output_tokens ?? 1400);
      const outputTokens = Math.min(8192, Math.max(64, Number.isFinite(requestedOutput) ? requestedOutput : 1400));
      return { model, cost: estimateOpenAiCost(model, inputTokens, outputTokens) };
    } catch { return { model: "", cost: 0 }; }
  }
  if (target === "audio/speech") {
    try {
      const payload = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
      return { model: String(payload.model ?? "tts-1"), cost: String(payload.input ?? "").length * 15 / 1_000_000 };
    } catch { return { model: "tts-1", cost: 0 }; }
  }
  // Multipart length is not a reliable duration, so reserve a small safe
  // floor. The response is settled to the actual model usage when available.
  const model = body.toString("utf8").match(/name="model"\r?\n\r?\n([^\r\n]+)/)?.[1]?.trim() ?? "gpt-transcribe";
  return { model, cost: contentType?.includes("multipart") ? 0.01 : 0 };
}

export async function createControlPlane(rawOptions: NodeJS.ProcessEnv | ControlPlaneOptions = process.env) {
  const options = environmentSchema.parse(rawOptions);
  const publicUrl = options.CONTROL_PLANE_PUBLIC_URL.replace(/\/$/, "");
  const store = new ControlPlaneStore(path.resolve(options.CONTROL_PLANE_DATA_DIR)); await store.load();
  const billing: BillingConfig = {
    enabled: options.BILLING_ENABLED === "true", freeUntil: options.BILLING_FREE_UNTIL,
    monthlyPriceCents: options.BILLING_MONTHLY_PRICE_CENTS, currency: options.BILLING_CURRENCY,
    graceDays: options.BILLING_GRACE_DAYS, maxAiRequests: options.BILLING_MAX_AI_REQUESTS, maxAiUsd: options.BILLING_MAX_AI_USD,
    maxSmsMessages: options.BILLING_MAX_SMS_MESSAGES, maxCallMinutes: options.BILLING_MAX_CALL_MINUTES,
    stripeSecretKey: options.STRIPE_SECRET_KEY, stripePriceId: options.STRIPE_PRICE_ID,
    stripeWebhookSecret: options.STRIPE_WEBHOOK_SECRET, publicUrl
  };
  const googleAuth: GoogleAccountAuthConfig = {
    clientId: options.GOOGLE_AUTH_CLIENT_ID,
    clientSecret: options.GOOGLE_AUTH_CLIENT_SECRET,
    redirectUri: options.GOOGLE_AUTH_REDIRECT_URI ?? `${publicUrl}/v1/auth/google/callback`
  };
  const client = twilio(options.TWILIO_ACCOUNT_SID, options.TWILIO_AUTH_TOKEN);
  const app = express(); const server = createServer(app);
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (req.path === "/health" || req.path.startsWith("/v1/") || req.path.startsWith("/twilio/")) res.setHeader("Cache-Control", "no-store");
    next();
  });
  const devices = new Map<string, WebSocket>(); const calls = new Map<string, CallConnection>();
  const requestTimes = new Map<string, number[]>();
  // Single-process reservation closes the race where two simultaneous calls
  // both pass the $3 preflight before either provider response is recorded.
  const aiReservations = new Map<string, number>();
  const messageTimes = new Map<string, number[]>();
  const authStarts = new Map<string, number[]>();
  const workspaceAttempts = new Map<string, WorkspaceAuthAttempt>();
  const workspaceStates = new Map<string, string>();
  const cleanupWorkspaceAttempts = () => {
    const now = Date.now();
    for (const [id, attempt] of workspaceAttempts) {
      if (attempt.expiresAt > now) continue;
      workspaceAttempts.delete(id); workspaceStates.delete(attempt.state);
    }
  };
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
    googleAuthConfigured: Boolean(googleAuth.clientId && googleAuth.clientSecret),
    googleWorkspaceConfigured: Boolean(googleAuth.clientId && googleAuth.clientSecret),
    accessCodeConfigured: false,
    accessRequired: false,
    publicSignup: true,
    subscriptionRequired: true,
    ...(process.env.RAILWAY_GIT_COMMIT_SHA ? { revision: process.env.RAILWAY_GIT_COMMIT_SHA.slice(0, 7) } : {})
  }));

  app.post("/v1/stripe/webhook", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !verifyStripeWebhook(req.body, req.header("stripe-signature"), billing.stripeWebhookSecret)) return res.status(400).send("Invalid webhook signature");
    try {
      const event = JSON.parse(req.body.toString("utf8")) as { id?: string; type?: string; created?: number; data?: { object?: Record<string, unknown> } };
      if (!event.id || !event.type || !event.data?.object) return res.status(400).send("Invalid webhook event");
      if (store.hasBillingEvent(event.id)) return res.json({ received: true, duplicate: true });
      const object = event.data.object;
      if (event.type === "checkout.session.completed") {
        const metadata = object.metadata as Record<string, unknown> | undefined;
        const accountId = String(metadata?.accountId ?? "");
        const metadataDevice = String(metadata?.deviceId ?? object.client_reference_id ?? "");
        const deviceId = (accountId && store.getActiveDeviceForAccount(accountId)) || metadataDevice;
        const customerId = typeof object.customer === "string" ? object.customer : undefined;
        const resolvedAccountId = accountId || store.getDevice(deviceId)?.accountId;
        if (store.getDevice(deviceId)) store.upsertBillingAccount(checkoutBillingAccount(store.getBillingAccount(deviceId), {
          deviceId, accountId: resolvedAccountId,
          customerId,
          subscriptionId: typeof object.subscription === "string" ? object.subscription : undefined,
          email: String((object.customer_details as Record<string, unknown> | undefined)?.email ?? "") || undefined
        }));
        if (customerId && resolvedAccountId) await linkStripeCustomerToAccount(billing, customerId, resolvedAccountId);
      } else if (event.type.startsWith("customer.subscription.")) {
        const customerId = typeof object.customer === "string" ? object.customer : undefined;
        const subscriptionId = typeof object.id === "string" ? object.id : undefined;
        const metadata = object.metadata as Record<string, unknown> | undefined;
        const accountId = String(metadata?.accountId ?? "");
        const metadataDevice = String(metadata?.deviceId ?? "");
        const existingBilling = store.findBillingAccount({ customerId, subscriptionId });
        const deviceId = (accountId && store.getActiveDeviceForAccount(accountId))
          || (existingBilling?.accountId && store.getActiveDeviceForAccount(existingBilling.accountId))
          || (metadataDevice && store.getDevice(metadataDevice) ? metadataDevice : existingBilling?.deviceId) || "";
        if (deviceId) store.upsertBillingAccount({
          deviceId, accountId: accountId || existingBilling?.accountId || store.getDevice(deviceId)?.accountId,
          customerId, subscriptionId, status: event.type.endsWith(".deleted") ? "canceled" : String(object.status ?? "inactive"),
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

  app.get("/billing/success", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    return res.type("html").send("<!doctype html><meta charset=utf-8><meta name=viewport content=\"width=device-width\"><title>Return to DialDo</title><style>body{font:18px system-ui;background:#07100d;color:#eafff4;display:grid;place-items:center;min-height:100vh}main{max-width:560px;padding:40px;text-align:center}h1{color:#baff31}</style><main><h1>Return to DialDo</h1><p>The app will check your payment securely with the service before enabling your subscription. This can take a few moments.</p><p>Seeing this page alone does not confirm payment or activate an account.</p></main>");
  });
  app.get("/billing/cancel", (_req, res) => res.type("html").send("<!doctype html><meta charset=utf-8><title>Checkout canceled</title><style>body{font:18px system-ui;background:#07100d;color:#eafff4;display:grid;place-items:center;min-height:100vh}main{max-width:560px;padding:40px;text-align:center}</style><main><h1>Checkout canceled</h1><p>No payment was made. Return to DialDo whenever you are ready.</p></main>"));
  const legalPage = (title: string, sections: Array<[string, string]>) => `<!doctype html><html><head><meta charset=utf-8><meta name=viewport content="width=device-width"><title>${xmlEscape(title)} · DialDo</title><style>body{font:16px/1.65 system-ui;background:#f3f0e9;color:#181713;margin:0}main{max-width:760px;margin:50px auto;padding:42px;background:#fffdf8;border:1px solid #d8d2c7;border-radius:24px}h1{font-size:36px;margin:0 0 8px}h2{font-size:18px;margin:28px 0 7px}p{color:#5f594f}small{color:#81796d}a{color:#5b4cdd}@media(max-width:820px){main{margin:0;border:0;border-radius:0;padding:28px}}</style></head><body><main><small>Effective July 27, 2026</small><h1>${xmlEscape(title)}</h1>${sections.map(([heading, body]) => `<h2>${xmlEscape(heading)}</h2><p>${xmlEscape(body)}</p>`).join("")}<p><a href="/health">DialDo service status</a></p></main></body></html>`;
  app.get("/privacy", (_req, res) => res.type("html").send(legalPage("Privacy Notice", [
    ["What DialDo processes", "DialDo stores your verified Google account identifier, name, email, paired Mac identifiers, assigned phone number, subscription status, usage totals, and security/audit records. Optional Gmail, Calendar, and Drive refresh tokens are stored in that Mac's Keychain; the gateway handles them transiently during OAuth exchange and access-token refresh. Google passwords and full payment-card details are never received by DialDo."],
    ["Voice and AI data", "Phone audio is transmitted through Twilio and may be transcribed or processed by configured AI providers to understand and perform your request. Local files remain on the Mac unless a requested task requires sending content to an external service, email recipient, or AI model."],
    ["Local computer access", "The Mac agent performs approved actions locally using permissions granted in macOS. DialDo cannot bypass Apple permission prompts, FileVault, a powered-off Mac, or a logged-out desktop session."],
    ["Retention and providers", "Account, billing, number assignment, usage, and security records are retained while the service is active and as needed for fraud prevention, billing, and legal obligations. Twilio, Stripe, Google, OpenAI, Cloudflare, and Railway process limited data as service providers under their own policies."],
    ["Your choices", "You can disconnect optional Google Workspace tools, cancel billing through Stripe, revoke Mac permissions, or stop using DialDo. Before unrestricted public launch, account export and deletion must be available through the service operator."]
  ])));
  app.get("/terms", (_req, res) => res.type("html").send(legalPage("Terms of Service", [
    ["The service", "DialDo provides a voice-controlled Mac agent, one active paired Mac, and one personal phone number per DialDo Personal account. Availability depends on the Mac being powered on, awake, online, logged in, and granted the necessary Apple permissions."],
    ["Pricing", `DialDo Personal requires a paid ${formatMonthlyPrice(billing)} monthly subscription, plus any clearly disclosed taxes. There is no free trial. It includes one active paired Mac, one dedicated number, and the usage allowances shown before checkout. Your subscription renews monthly until canceled through Manage billing. A scheduled cancellation keeps access through the paid period; failed or expired payments stop access.`],
    ["Acceptable use", "Do not use DialDo to access another person’s computer or accounts without permission, violate law, evade security controls, send abuse or spam, or perform safety-critical actions where an automation mistake could cause harm."],
    ["Automation limitations", "Speech recognition, AI planning, browser automation, and computer control can misunderstand instructions or fail when interfaces, permissions, connectivity, or account sessions change. Review important results and keep backups."],
    ["Account security", "You are responsible for protecting your Google account, allowed caller number, spoken PIN, Mac login, and any connected provider accounts. Signing into a replacement Mac moves the DialDo seat and number away from the previous Mac."]
  ])));

  app.get("/public-artifacts/:name", async (req, res) => {
    if (!/^[a-f0-9]{64}\.(?:png|jpg|jpeg)$/.test(req.params.name)) return res.status(404).send("Not found");
    const file = path.join(artifactFolder, req.params.name);
    try { if (Date.now() - (await stat(file)).mtimeMs > 60 * 60_000) { await rm(file, { force: true }); return res.status(404).send("Not found"); } }
    catch { return res.status(404).send("Not found"); }
    res.setHeader("Cache-Control", "private, max-age=300"); res.setHeader("X-Content-Type-Options", "nosniff"); return res.sendFile(file);
  });

  app.post("/v1/artifacts", express.raw({ type: ["image/png", "image/jpeg"], limit: "10mb" }), async (req, res) => {
    const deviceId = store.authenticate(bearer(req.header("authorization"))); if (!deviceId) return res.status(401).json({ error: "Invalid device credential." });
    if (!store.hasApprovedAccess(deviceId)) return res.status(403).json({ error: "Sign in with Google in the DialDo Mac app to continue.", signInRequired: true });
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
    if (!store.hasApprovedAccess(deviceId)) return res.status(403).json({ error: "Sign in with Google in the DialDo Mac app to continue.", signInRequired: true });
    if (!requireEntitlement(deviceId, res)) return;
    const usage = store.getMonthlyUsage(deviceId);
    if (usage.aiRequests >= billing.maxAiRequests) return res.status(429).json({ error: "Monthly AI request allowance reached.", billing: billingPayload(deviceId) });
    const target = req.path.replace(/^\/v1\/openai\//, "");
    const rawRequestBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ?? "");
    const estimate = estimatedProxyCost(target, rawRequestBody, req.header("content-type"));
    const reserved = aiReservations.get(deviceId) ?? 0;
    if ((usage.aiEstimatedUsd ?? 0) + reserved + estimate.cost > billing.maxAiUsd) {
      return res.status(429).json({ error: "Monthly AI budget reached. DialDo paused new AI work until your allowance resets.", code: "AI_BUDGET_EXCEEDED", billing: billingPayload(deviceId) });
    }
    aiReservations.set(deviceId, reserved + estimate.cost);
    const now = Date.now(); const recent = (requestTimes.get(deviceId) ?? []).filter((time) => now - time < 60_000);
    if (recent.length >= options.CONTROL_PLANE_AI_RPM) return res.status(429).json({ error: "Device AI request limit reached. Try again shortly." });
    recent.push(now); requestTimes.set(deviceId, recent);
    store.incrementMonthlyUsage(deviceId, "ai_requests");
    try {
      let requestBody = rawRequestBody;
      if (target === "responses") {
        const payload = JSON.parse(requestBody.toString("utf8")) as Record<string, unknown>;
        const allowedModels = new Set(["gpt-5-nano", "gpt-5.4-nano", "gpt-5.4-mini", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol", "gpt-6-astra"]);
        if (!allowedModels.has(String(payload.model ?? ""))) return res.status(400).json({ error: "This model is not enabled for managed devices." });
        if (Array.isArray(payload.tools) && payload.tools.some((tool) => {
          const type = tool && typeof tool === "object" ? String((tool as Record<string, unknown>).type ?? "") : "";
          return !["function", "web_search"].includes(type);
        })) return res.status(400).json({ error: "A requested hosted tool is not enabled for managed devices." });
        payload.store = false; payload.background = false;
        const requestedOutput = Number(payload.max_output_tokens ?? 4096);
        payload.max_output_tokens = Math.min(8192, Math.max(64, Number.isFinite(requestedOutput) ? requestedOutput : 4096));
        requestBody = Buffer.from(JSON.stringify(payload));
      } else if (target === "audio/speech") {
        const payload = JSON.parse(requestBody.toString("utf8")) as Record<string, unknown>;
        if (payload.model !== "tts-1") return res.status(400).json({ error: "This speech model is not enabled for managed devices." });
        if (String(payload.input ?? "").length > 4096) return res.status(400).json({ error: "Speech output is too long." });
      } else if (target === "audio/transcriptions") {
        const modelMatch = requestBody.toString("utf8").match(/name="model"\r?\n\r?\n([^\r\n]+)/);
        const model = modelMatch?.[1]?.trim() ?? "";
        if (!new Set(["gpt-transcribe", "gpt-4o-transcribe", "gpt-4o-mini-transcribe"]).has(model)) {
          return res.status(400).json({ error: "This transcription model is not enabled for managed devices." });
        }
      }
      const response = await fetch(`https://api.openai.com/v1/${target}`, {
        method: "POST",
        headers: { authorization: `Bearer ${options.OPENAI_API_KEY}`, "content-type": req.header("content-type") ?? "application/octet-stream" },
        body: new Uint8Array(requestBody),
        signal: AbortSignal.timeout(target === "responses" ? 120_000 : 45_000)
      });
      const responseBytes = Buffer.from(await response.arrayBuffer());
      if (response.ok) {
        let actualCost = estimate.cost;
        if (target === "responses") {
          try {
            const result = JSON.parse(responseBytes.toString("utf8")) as { usage?: { input_tokens?: number; output_tokens?: number }; model?: string };
            actualCost = estimateOpenAiCost(String(result.model ?? estimate.model), Number(result.usage?.input_tokens ?? 0), Number(result.usage?.output_tokens ?? 0)) || estimate.cost;
          } catch { /* keep the conservative preflight estimate */ }
        } else if (target === "audio/transcriptions") {
          try {
            const result = JSON.parse(responseBytes.toString("utf8")) as { usage?: { seconds?: number; type?: string } };
            const seconds = Number(result.usage?.seconds);
            if (Number.isFinite(seconds) && seconds > 0) actualCost = seconds / 60 * (estimate.model === "gpt-transcribe" ? 0.0045 : 0.006);
          } catch { /* keep the conservative floor */ }
        }
        store.recordAiSpend(deviceId, actualCost);
      }
      res.status(response.status);
      for (const name of ["content-type", "openai-request-id", "x-request-id"]) { const value = response.headers.get(name); if (value) res.setHeader(name, value); }
      return res.send(responseBytes);
    } catch (error) {
      logger.error({ err: error, deviceId, target }, "managed OpenAI proxy failed");
      return res.status(502).json({ error: "The managed AI service is temporarily unavailable." });
    } finally {
      const remaining = (aiReservations.get(deviceId) ?? 0) - estimate.cost;
      if (remaining > 0.0000001) aiReservations.set(deviceId, remaining); else aiReservations.delete(deviceId);
    }
  });

  app.use(express.urlencoded({ extended: false }));
  app.use(express.json({ limit: "256kb" }));

  app.post("/v1/auth/google/start", (req, res, next) => {
    try {
      const source = req.header("cf-connecting-ip") || req.socket.remoteAddress || "unknown";
      const now = Date.now(); const recent = (authStarts.get(source) ?? []).filter((time) => now - time < 60_000);
      if (recent.length >= 10) return res.status(429).json({ error: "Too many sign-in attempts. Wait one minute and try again." });
      recent.push(now); authStarts.set(source, recent);
      const input = z.object({
        deviceId: z.string().uuid(), deviceToken: z.string().min(32).max(256),
        label: z.string().trim().min(1).max(100), acceptTerms: z.literal(true)
      }).parse(req.body);
      const state = randomBytes(32).toString("base64url");
      const authorization = createGoogleSignIn(googleAuth, state);
      const attempt = store.createAuthAttempt({ ...input, state, codeVerifier: authorization.verifier, termsVersion: "2026-07-27" });
      return res.status(201).json({ attemptId: attempt.id, secret: attempt.secret, expiresAt: attempt.expiresAt, url: authorization.url });
    } catch (error) { next(error); }
  });

  app.get("/v1/auth/google/callback", async (req, res) => {
    const state = String(req.query.state ?? ""); const code = String(req.query.code ?? "");
    const page = (title: string, message: string, success: boolean) => res.status(success ? 200 : 400).type("html").send(
      `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width"><title>${xmlEscape(title)}</title><style>body{font:17px system-ui;background:#f3f0e9;color:#181713;display:grid;place-items:center;min-height:100vh;margin:0}main{max-width:520px;padding:42px;text-align:center;background:#fffdf8;border:1px solid #d8d2c7;border-radius:24px;box-shadow:12px 12px 0 ${success ? "#d7ff43" : "#ff5c35"}}h1{font-size:28px}p{line-height:1.55;color:#615b52}</style><main><h1>${xmlEscape(title)}</h1><p>${xmlEscape(message)}</p></main>`
    );
    cleanupWorkspaceAttempts();
    const workspaceAttempt = workspaceAttempts.get(workspaceStates.get(state) ?? "");
    if (workspaceAttempt) {
      if (workspaceAttempt.status === "complete") return page("Google tools connected", "Return to DialDo. Email, Calendar, and app-created Drive files are ready.", true);
      if (!code) {
        workspaceAttempt.status = "failed"; workspaceAttempt.error = "Google access was canceled.";
        return page("Connection canceled", "No Google tool access was granted. Return to DialDo and try again when ready.", false);
      }
      try {
        const tokens = await completeGoogleWorkspaceAuthorization(googleAuth, code, workspaceAttempt.verifier);
        workspaceAttempt.status = "complete"; workspaceAttempt.refreshToken = tokens.refreshToken;
        workspaceAttempt.email = tokens.email; workspaceAttempt.expiresAt = Date.now() + 10 * 60_000;
        return page("Google tools connected", "Return to DialDo. Email, Calendar, and app-created Drive files are ready.", true);
      } catch (error) {
        logger.error({ err: error, deviceId: workspaceAttempt.deviceId }, "Google Workspace connection failed");
        workspaceAttempt.status = "failed"; workspaceAttempt.error = "Google email and calendar access could not be completed. Try again.";
        return page("Could not connect Google", workspaceAttempt.error, false);
      }
    }
    if (!state || !code) {
      if (state) store.failAuthAttempt(state, "Google sign-in was canceled.");
      return page("Sign-in canceled", "Return to DialDo and try again.", false);
    }
    const attempt = store.getPendingAuthAttempt(state);
    if (!attempt) return page("Sign-in expired", "Return to DialDo and start a new sign-in.", false);
    try {
      const identity = await completeGoogleSignIn(googleAuth, code, attempt.codeVerifier);
      const account = store.completeAuthAttempt(state, identity);
      const activeDevice = store.getActiveDeviceForAccount(account.id);
      for (const [deviceId, socket] of devices) {
        if (deviceId !== activeDevice && store.getDevice(deviceId)?.accountId === account.id) socket.close(4001, "This DialDo account moved to another Mac");
      }
      return page("You’re signed in", "Return to DialDo. Your Google account is connected. The app will restore your existing subscription or guide you through payment and Mac setup.", true);
    } catch (error) {
      logger.error({ err: error }, "Google account sign-in failed");
      store.failAuthAttempt(state, "Google sign-in could not be completed. Try again.");
      return page("Could not sign in", "Return to DialDo and try again.", false);
    }
  });

  app.post("/v1/auth/google/status", (req, res) => {
    const input = z.object({ attemptId: z.string().uuid(), secret: z.string().min(32).max(256) }).parse(req.body);
    const status = store.getAuthAttemptStatus(input.attemptId, input.secret);
    if (!status) return res.status(404).json({ error: "Sign-in attempt not found." });
    return res.json(status);
  });

  app.post("/v1/enroll", (_req, res) => res.status(410).json({
    error: "Code-based enrollment has ended. Update DialDo and sign in with Google.", signInRequired: true
  }));

  const requireDevice: express.RequestHandler = (req, res, next) => {
    const id = store.authenticate(bearer(req.header("authorization")));
    if (!id) return res.status(401).json({ error: "Invalid device credential." });
    (req as express.Request & { deviceId?: string }).deviceId = id; next();
  };

  const requireAccess: express.RequestHandler = (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId?: string }).deviceId;
    if (!deviceId || !store.hasApprovedAccess(deviceId)) return res.status(403).json({
      error: "Sign in with Google in the DialDo Mac app to continue.", signInRequired: true, accessRequired: false
    });
    next();
  };

  // Compatibility for older desktop versions; no invitation code is required.
  // This confirms Google identity only, never payment entitlement.
  app.post("/v1/access/verify", requireDevice, requireAccess, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    const account = store.getAccountForDevice(deviceId);
    return res.json({ approved: true, accessRequired: false, account, billing: billingPayload(deviceId) });
  });

  app.post("/v1/google/start", requireDevice, requireAccess, (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      if (!googleAuth.clientId || !googleAuth.clientSecret) return res.status(503).json({ error: "Google email and calendar access is temporarily unavailable." });
      if (!requireEntitlement(deviceId, res)) return;
      if (!store.getAccountForDevice(deviceId)) return res.status(409).json({ error: "Sign in to your DialDo account before connecting email and calendar." });
      cleanupWorkspaceAttempts();
      for (const [id, existing] of workspaceAttempts) {
        if (existing.deviceId !== deviceId) continue;
        workspaceAttempts.delete(id); workspaceStates.delete(existing.state);
      }
      const id = randomUUID(); const secret = randomBytes(32).toString("base64url");
      const state = `workspace.${randomBytes(32).toString("base64url")}`;
      const authorization = createGoogleWorkspaceAuthorization(googleAuth, state);
      const attempt: WorkspaceAuthAttempt = {
        id, secret, state, deviceId, verifier: authorization.verifier,
        expiresAt: Date.now() + 10 * 60_000, status: "pending"
      };
      workspaceAttempts.set(id, attempt); workspaceStates.set(state, id);
      return res.status(201).json({ attemptId: id, secret, expiresAt: new Date(attempt.expiresAt).toISOString(), url: authorization.url });
    } catch (error) { next(error); }
  });

  app.post("/v1/google/status", requireDevice, requireAccess, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    if (!requireEntitlement(deviceId, res)) return;
    const input = z.object({ attemptId: z.string().uuid(), secret: z.string().min(32).max(256) }).parse(req.body);
    cleanupWorkspaceAttempts();
    const attempt = workspaceAttempts.get(input.attemptId);
    if (!attempt || attempt.deviceId !== deviceId || !safeEqual(attempt.secret, input.secret)) return res.status(404).json({ error: "Google connection attempt not found or expired." });
    if (attempt.status === "complete") return res.json({ status: "complete", refreshToken: attempt.refreshToken, email: attempt.email });
    return res.json({ status: attempt.status, ...(attempt.error ? { error: attempt.error } : {}) });
  });

  app.post("/v1/google/ack", requireDevice, requireAccess, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    const input = z.object({ attemptId: z.string().uuid(), secret: z.string().min(32).max(256) }).parse(req.body);
    const attempt = workspaceAttempts.get(input.attemptId);
    if (!attempt || attempt.deviceId !== deviceId || !safeEqual(attempt.secret, input.secret)) return res.status(404).json({ error: "Google connection attempt not found or expired." });
    workspaceAttempts.delete(attempt.id); workspaceStates.delete(attempt.state);
    return res.json({ ok: true });
  });

  app.post("/v1/google/token", requireDevice, requireAccess, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      if (!requireEntitlement(deviceId, res)) return;
      const input = z.object({ refreshToken: z.string().min(20).max(4096) }).parse(req.body);
      return res.json(await refreshGoogleWorkspaceAccessToken(googleAuth, input.refreshToken));
    } catch (error) {
      logger.warn({ err: error, deviceId }, "Google Workspace token refresh failed");
      return next(Object.assign(new Error("Google access expired. Reconnect Email & Calendar in DialDo."), { statusCode: 401 }));
    }
  });

  app.get("/v1/device", requireDevice, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    res.json({
      device: store.getDevice(deviceId), account: store.getAccountForDevice(deviceId),
      number: store.getNumberForDevice(deviceId)?.phoneNumber,
      accessApproved: store.hasApprovedAccess(deviceId),
      accessRequired: false, subscriptionRequired: true,
      online: devices.get(deviceId)?.readyState === WebSocket.OPEN, billing: billingPayload(deviceId)
    });
  });

  app.get("/v1/account", requireDevice, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    const account = store.getAccountForDevice(deviceId);
    if (!account) return res.status(404).json({ error: "This installation is not connected to a DialDo account." });
    return res.json({ account, number: store.getNumberForDevice(deviceId)?.phoneNumber, billing: billingPayload(deviceId) });
  });

  app.get("/v1/billing", requireDevice, requireAccess, (req, res) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    return res.json(billingPayload(deviceId));
  });

  app.post("/v1/billing/checkout", requireDevice, requireAccess, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      const input = z.object({ email: z.string().email().optional() }).parse(req.body ?? {});
      const account = store.getBillingAccount(deviceId);
      if (hasManageableSubscription(account)) return res.status(409).json({ error: "A subscription already exists. Use Manage billing instead." });
      const owner = store.getAccountForDevice(deviceId);
      return res.json(await createCheckoutSession(billing, {
        deviceId, accountId: owner?.id, account, email: owner?.email ?? input.email,
        checkoutAttempt: store.getOrCreateCheckoutAttempt(deviceId, billing.stripePriceId ?? "", owner?.email ?? input.email)
      }));
    } catch (error) { next(error); }
  });

  app.post("/v1/billing/portal", requireDevice, requireAccess, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try { return res.json(await createPortalSession(billing, store.getBillingAccount(deviceId))); }
    catch (error) { next(error); }
  });

  app.post("/v1/twilio/messages", requireDevice, requireAccess, async (req, res, next) => {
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

  app.post("/v1/claim-number", requireDevice, requireAccess, async (req, res, next) => {
    const deviceId = (req as express.Request & { deviceId: string }).deviceId;
    try {
      if (!requireEntitlement(deviceId, res)) return;
      return await serializeClaim(async () => {
        // A queued claim may outlive the account's payment or active device.
        if (!store.hasApprovedAccess(deviceId)) return res.status(403).json({ error: "Sign in with Google to continue.", signInRequired: true });
        if (!requireEntitlement(deviceId, res)) return;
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
    if (!store.hasApprovedAccess(route.deviceId)) return res.type("text/xml").send("<Response><Say>Sign in with Google in the DialDo Mac app to activate this computer.</Say><Hangup/></Response>");
    if (!entitlementFor(route.deviceId).allowed) return res.type("text/xml").send("<Response><Say>Your DialDo subscription needs attention. Open the app to reactivate service.</Say><Hangup/></Response>");
    const usage = store.getMonthlyUsage(route.deviceId);
    if (usage.callSeconds >= billing.maxCallMinutes * 60) return res.type("text/xml").send("<Response><Say>Your monthly calling allowance has been reached. Open the app for details.</Say><Hangup/></Response>");
    if (devices.get(route.deviceId)?.readyState !== WebSocket.OPEN) return res.type("text/xml").send("<Response><Say>Your DialDo Mac is offline. Please try again when it is awake and connected.</Say><Hangup/></Response>");
    const stream = `${wsBase(publicUrl)}/media-stream/${route.routeToken}`;
    return res.type("text/xml").send(`<?xml version="1.0" encoding="UTF-8"?><Response><Say>Automated assistant. Say your PIN.</Say><Connect><Stream url="${xmlEscape(stream)}"><Parameter name="caller" value="${xmlEscape(caller)}"/><Parameter name="calledNumber" value="${xmlEscape(phone)}"/></Stream></Connect><Hangup/></Response>`);
  });

  app.use((req, res) => res.status(404).json({ error: "Endpoint not found." }));

  app.use((error: Error & { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (error instanceof z.ZodError) return res.status(400).json({ error: error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ") });
    const status = error.statusCode && error.statusCode >= 400 && error.statusCode < 600 ? error.statusCode : 500;
    if (status >= 500) logger.error({ err: error }, "control plane request failed");
    return res.status(status).json({ error: status >= 500 ? "The service could not complete this request." : error.message });
  });

  const deviceWss = new WebSocketServer({ noServer: true }); const mediaWss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", publicUrl); const credential = bearer(request.headers.authorization);
    if (url.pathname === "/v1/device-relay") {
      const deviceId = store.authenticate(credential);
      if (!deviceId || !store.hasApprovedAccess(deviceId) || !entitlementFor(deviceId).allowed) return socket.destroy();
      return deviceWss.handleUpgrade(request, socket, head, (ws) => deviceWss.emit("connection", ws, request, deviceId));
    }
    const match = url.pathname.match(/^\/media-stream\/([a-f0-9]{64})$/);
    if (!match) return socket.destroy();
    const route = store.getNumberByRoute(match[1]!); if (!route || !store.hasApprovedAccess(route.deviceId) || !entitlementFor(route.deviceId).allowed || devices.get(route.deviceId)?.readyState !== WebSocket.OPEN) return socket.destroy();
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
        if (!store.hasApprovedAccess(deviceId) || !entitlementFor(deviceId).allowed) return ws.close(4003, "An active paid Google account is required");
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
    ws.on("message", (raw: import("ws").RawData) => {
      if (!store.hasApprovedAccess(deviceId) || !entitlementFor(deviceId).allowed) return ws.close(4003, "Subscription is no longer active");
      if (device.readyState === WebSocket.OPEN) device.send(JSON.stringify({ type: "call_frame", callId, frame: raw.toString() }));
    });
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
