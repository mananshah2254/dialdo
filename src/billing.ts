import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { BillingAccount, MonthlyUsage } from "./control-plane-store.js";

export type BillingConfig = {
  enabled: boolean;
  freeUntil: Date;
  monthlyPriceCents: number;
  currency: string;
  graceDays: number;
  maxAiRequests: number;
  maxSmsMessages: number;
  maxCallMinutes: number;
  stripeSecretKey?: string;
  stripePriceId?: string;
  stripeWebhookSecret?: string;
  publicUrl: string;
};

export type BillingEntitlement = {
  allowed: boolean;
  state: "disabled" | "launch_free" | "trialing" | "active" | "grace" | "inactive";
  message: string;
  freeUntil: string;
  monthlyPriceCents: number;
  currency: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd: boolean;
};

export function formatMonthlyPrice(config: Pick<BillingConfig, "monthlyPriceCents" | "currency">) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: config.currency.toUpperCase(),
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(config.monthlyPriceCents / 100);
}

export function billingEntitlement(account: BillingAccount | undefined, config: BillingConfig, now = new Date()): BillingEntitlement {
  const common = {
    freeUntil: config.freeUntil.toISOString(), monthlyPriceCents: config.monthlyPriceCents,
    currency: config.currency, currentPeriodEnd: account?.currentPeriodEnd, cancelAtPeriodEnd: account?.cancelAtPeriodEnd ?? false
  };
  if (!config.enabled) return { ...common, allowed: true, state: "disabled", message: "Billing is disabled." };
  if (now < config.freeUntil) return { ...common, allowed: true, state: "launch_free", message: "Free launch access is active." };
  if (account?.status === "trialing") return { ...common, allowed: true, state: "trialing", message: "Your trial is active." };
  if (account?.status === "active") {
    const periodEnd = account?.currentPeriodEnd ? new Date(account.currentPeriodEnd) : undefined;
    const allowed = account?.status === "active" && (!periodEnd || periodEnd > now);
    return { ...common, allowed, state: allowed ? "active" : "inactive", message: allowed ? "Your subscription is active." : "Your subscription is inactive." };
  }
  if (account?.status === "past_due") {
    const graceEnd = new Date(new Date(account.statusChangedAt ?? account.updatedAt).getTime() + config.graceDays * 86_400_000);
    if (now < graceEnd) return { ...common, allowed: true, state: "grace", message: "Payment needs attention. DialDo remains active during the grace period." };
  }
  return { ...common, allowed: false, state: "inactive", message: `A ${formatMonthlyPrice(config)} monthly subscription is required to use DialDo.` };
}

export function billingStatus(account: BillingAccount | undefined, usage: MonthlyUsage, config: BillingConfig, now = new Date()) {
  return {
    ...billingEntitlement(account, config, now),
    hasSubscription: hasManageableSubscription(account),
    configured: Boolean(config.stripeSecretKey && config.stripePriceId && config.stripeWebhookSecret),
    usage,
    limits: { aiRequests: config.maxAiRequests, smsMessages: config.maxSmsMessages, callMinutes: config.maxCallMinutes },
    plan: { name: "DialDo Personal", interval: "month", dedicatedNumber: true }
  };
}

export function hasManageableSubscription(account: BillingAccount | undefined) {
  if (!account?.subscriptionId) return false;
  return !new Set(["canceled", "cancelled", "incomplete_expired"]).has(account.status ?? "pending");
}

export function checkoutBillingAccount(existing: BillingAccount | undefined, input: {
  deviceId: string; accountId?: string; customerId?: string; subscriptionId?: string; email?: string;
}): Omit<BillingAccount, "updatedAt"> {
  const preservesExistingSubscription = Boolean(existing && (!input.subscriptionId || input.subscriptionId === existing.subscriptionId));
  return {
    deviceId: input.deviceId,
    accountId: input.accountId ?? existing?.accountId,
    customerId: input.customerId ?? existing?.customerId,
    subscriptionId: input.subscriptionId ?? existing?.subscriptionId,
    email: input.email ?? existing?.email,
    status: preservesExistingSubscription ? (existing?.status ?? "pending") : "pending",
    currentPeriodEnd: preservesExistingSubscription ? existing?.currentPeriodEnd : undefined,
    cancelAtPeriodEnd: preservesExistingSubscription ? (existing?.cancelAtPeriodEnd ?? false) : false,
    statusChangedAt: preservesExistingSubscription ? existing?.statusChangedAt : undefined,
    stripeEventCreated: preservesExistingSubscription ? existing?.stripeEventCreated : undefined
  };
}

async function stripeRequest(config: BillingConfig, path: string, body: URLSearchParams, idempotencyKey?: string) {
  if (!config.stripeSecretKey) throw Object.assign(new Error("Stripe is not configured yet."), { statusCode: 503 });
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method: "POST",
    headers: {
      authorization: `Basic ${Buffer.from(`${config.stripeSecretKey}:`).toString("base64")}`,
      "content-type": "application/x-www-form-urlencoded",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {})
    },
    body,
    signal: AbortSignal.timeout(30_000)
  });
  const result = await response.json() as Record<string, unknown>;
  if (!response.ok) {
    const stripeError = result.error as Record<string, unknown> | undefined;
    throw Object.assign(new Error(String(stripeError?.message ?? `Stripe request failed (${response.status}).`)), { statusCode: 502 });
  }
  return result;
}

export async function createCheckoutSession(config: BillingConfig, input: { deviceId: string; accountId?: string; account?: BillingAccount; email?: string }) {
  if (!config.stripePriceId) throw Object.assign(new Error("The Stripe price is not configured yet."), { statusCode: 503 });
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": config.stripePriceId,
    "line_items[0][quantity]": "1",
    client_reference_id: input.accountId ?? input.deviceId,
    "metadata[deviceId]": input.deviceId,
    "subscription_data[metadata][deviceId]": input.deviceId,
    success_url: `${config.publicUrl}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${config.publicUrl}/billing/cancel`,
    allow_promotion_codes: "true",
    payment_method_collection: "always"
  });
  if (input.accountId) {
    body.set("metadata[accountId]", input.accountId);
    body.set("subscription_data[metadata][accountId]", input.accountId);
  }
  if (input.account?.customerId) body.set("customer", input.account.customerId);
  else if (input.email) body.set("customer_email", input.email);
  const trialEnd = Math.floor(config.freeUntil.getTime() / 1000);
  if (config.freeUntil.getTime() - Date.now() > 48 * 60 * 60_000) body.set("subscription_data[trial_end]", String(trialEnd));
  const session = await stripeRequest(config, "checkout/sessions", body, `checkout-${input.deviceId}-${randomUUID()}`);
  if (!session.url) throw Object.assign(new Error("Stripe did not return a checkout link."), { statusCode: 502 });
  return { url: String(session.url), sessionId: String(session.id) };
}

export async function createPortalSession(config: BillingConfig, account: BillingAccount | undefined) {
  if (!account?.customerId) throw Object.assign(new Error("Start a subscription before opening billing management."), { statusCode: 409 });
  const session = await stripeRequest(config, "billing_portal/sessions", new URLSearchParams({ customer: account.customerId, return_url: config.publicUrl }));
  if (!session.url) throw Object.assign(new Error("Stripe did not return a billing portal link."), { statusCode: 502 });
  return { url: String(session.url) };
}

export async function linkStripeCustomerToAccount(config: BillingConfig, customerId: string, accountId: string) {
  await stripeRequest(config, `customers/${encodeURIComponent(customerId)}`, new URLSearchParams({
    "metadata[dialdoAccountId]": accountId
  }), `dialdo-customer-${accountId}`);
}

export function verifyStripeWebhook(rawBody: Buffer, signatureHeader: string | undefined, secret: string | undefined, nowSeconds = Math.floor(Date.now() / 1000)) {
  if (!secret || !signatureHeader) return false;
  const values = new Map<string, string[]>();
  for (const item of signatureHeader.split(",")) {
    const [key, value] = item.split("=", 2); if (!key || !value) continue;
    values.set(key, [...(values.get(key) ?? []), value]);
  }
  const timestamp = Number(values.get("t")?.[0]);
  if (!Number.isFinite(timestamp) || Math.abs(nowSeconds - timestamp) > 300) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(`${timestamp}.${rawBody.toString("utf8")}`).digest("hex"));
  return (values.get("v1") ?? []).some((signature) => {
    const actual = Buffer.from(signature);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}

export function unixDate(value: unknown) {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : undefined;
}

export function subscriptionPeriodEnd(subscription: Record<string, unknown>) {
  const items = subscription.items as Record<string, unknown> | undefined;
  const data = Array.isArray(items?.data) ? items.data : [];
  const candidates = [subscription.current_period_end, ...data.map((item) => (item as Record<string, unknown> | undefined)?.current_period_end)]
    .map(Number)
    .filter((value) => Number.isFinite(value) && value > 0);
  return candidates.length ? unixDate(Math.max(...candidates)) : undefined;
}
