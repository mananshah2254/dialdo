import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { billingEntitlement, billingStatus, checkoutBillingAccount, createCheckoutSession, hasManageableSubscription, subscriptionPeriodEnd, verifyStripeWebhook, type BillingConfig } from "../src/billing.js";
import type { BillingAccount } from "../src/control-plane-store.js";

const config: BillingConfig = {
  enabled: true, freeUntil: new Date("2026-08-16T05:00:00.000Z"), monthlyPriceCents: 999,
  currency: "usd", graceDays: 3, maxAiRequests: 1000, maxAiUsd: 3, maxSmsMessages: 50, maxCallMinutes: 60,
  publicUrl: "https://voice.example.com"
};
afterEach(() => vi.restoreAllMocks());

describe("billing entitlements", () => {
  it("requires a subscription even when an old launch cutoff is still in the future", () => {
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T04:59:59.999Z"))).toMatchObject({ allowed: false, state: "inactive" });
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T05:00:00.000Z"))).toMatchObject({ allowed: false, state: "inactive" });
    expect(billingEntitlement(undefined, { ...config, freeUntil: new Date("2100-01-01T00:00:00Z") }, new Date("2026-09-08T00:00:00Z")))
      .toMatchObject({ allowed: false, state: "inactive" });
  });

  it("uses the configured price in inactive messaging", () => {
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T05:00:00.000Z"))).toMatchObject({
      allowed: false,
      monthlyPriceCents: 999,
      message: "A $9.99 monthly subscription is required to use DialDo."
    });
  });

  it("allows active subscriptions and gives past-due accounts only the configured grace period", () => {
    const base = { deviceId: "device", cancelAtPeriodEnd: false, statusChangedAt: "2026-08-16T05:00:00.000Z", updatedAt: "2026-08-19T05:00:00.000Z" };
    expect(billingEntitlement({ ...base, status: "active", currentPeriodEnd: "2026-09-16T05:00:00.000Z" }, config, new Date("2026-08-20T00:00:00Z"))).toMatchObject({ allowed: true, state: "active" });
    expect(billingEntitlement({ ...base, status: "past_due", currentPeriodEnd: "2026-08-16T05:00:00.000Z" }, config, new Date("2026-08-18T00:00:00Z"))).toMatchObject({ allowed: true, state: "grace" });
    expect(billingEntitlement({ ...base, status: "past_due", currentPeriodEnd: "2026-08-16T05:00:00.000Z" }, config, new Date("2026-08-20T00:00:00Z"))).toMatchObject({ allowed: false, state: "inactive" });
  });

  it.each(["trialing", "pending", "incomplete", "incomplete_expired", "unpaid", "canceled", "paused"])("does not grant paid access for %s subscriptions", (status) => {
    const account: BillingAccount = {
      deviceId: "device", subscriptionId: "sub_test", status, cancelAtPeriodEnd: false,
      currentPeriodEnd: "2026-10-08T00:00:00Z", updatedAt: "2026-09-08T00:00:00Z"
    };
    expect(billingEntitlement(account, config, new Date("2026-09-08T00:00:00Z"))).toMatchObject({ allowed: false, state: "inactive" });
  });

  it.each([undefined, "", "invalid-date", "2026-09-07T00:00:00Z", "2026-09-08T00:00:00Z"])("requires a valid future expiry for active subscriptions (%s)", (currentPeriodEnd) => {
    const account: BillingAccount = {
      deviceId: "device", subscriptionId: "sub_test", status: "active", cancelAtPeriodEnd: false,
      currentPeriodEnd, updatedAt: "2026-09-08T00:00:00Z"
    };
    expect(billingEntitlement(account, config, new Date("2026-09-08T00:00:00Z"))).toMatchObject({ allowed: false, state: "inactive" });
  });

  it("preserves a canceled renewal until the paid period ends, but not after", () => {
    const account: BillingAccount = {
      deviceId: "device", subscriptionId: "sub_test", status: "active", cancelAtPeriodEnd: true,
      currentPeriodEnd: "2026-10-08T00:00:00Z", updatedAt: "2026-09-08T00:00:00Z"
    };
    expect(billingEntitlement(account, config, new Date("2026-10-07T23:59:59.999Z")))
      .toMatchObject({ allowed: true, state: "active", cancelAtPeriodEnd: true });
    expect(billingEntitlement(account, config, new Date("2026-10-08T00:00:00Z")))
      .toMatchObject({ allowed: false, state: "inactive", cancelAtPeriodEnd: true });
  });

  it("does not grant failed-payment grace when configured for immediate payment enforcement", () => {
    const account: BillingAccount = {
      deviceId: "device", subscriptionId: "sub_test", status: "past_due", cancelAtPeriodEnd: false,
      currentPeriodEnd: "2026-10-08T00:00:00Z", statusChangedAt: "2026-09-08T00:00:00Z", updatedAt: "2026-09-08T00:00:00Z"
    };
    expect(billingEntitlement(account, { ...config, graceDays: 0 }, new Date("2026-09-08T00:00:00Z")))
      .toMatchObject({ allowed: false, state: "inactive" });
  });

  it("reads renewal dates from current Stripe subscription items with a legacy fallback", () => {
    expect(subscriptionPeriodEnd({
      current_period_end: 1_800_000_000,
      items: { data: [{ current_period_end: 1_810_000_000 }, { current_period_end: 1_805_000_000 }] }
    })).toBe(new Date(1_810_000_000_000).toISOString());
    expect(subscriptionPeriodEnd({ current_period_end: 1_800_000_000 })).toBe(new Date(1_800_000_000_000).toISOString());
    expect(subscriptionPeriodEnd({ items: { data: [] } })).toBeUndefined();
  });

  it("does not let a late Checkout event regress subscription state", () => {
    const active: BillingAccount = {
      deviceId: "device", customerId: "cus_test", subscriptionId: "sub_test", status: "active",
      currentPeriodEnd: "2026-09-16T05:00:00.000Z", cancelAtPeriodEnd: true,
      statusChangedAt: "2026-08-16T05:00:00.000Z", stripeEventCreated: 1_800_000_010, updatedAt: "2026-08-16T05:00:01.000Z"
    };
    expect(checkoutBillingAccount(active, { deviceId: "device", customerId: "cus_test", subscriptionId: "sub_test" })).toMatchObject({
      status: "active", currentPeriodEnd: active.currentPeriodEnd, cancelAtPeriodEnd: true, stripeEventCreated: 1_800_000_010
    });
    expect(checkoutBillingAccount({ ...active, status: "canceled" }, { deviceId: "device", subscriptionId: "sub_new" })).toMatchObject({
      subscriptionId: "sub_new", status: "pending", cancelAtPeriodEnd: false
    });
  });

  it("opens new Checkout only for accounts without a manageable subscription", () => {
    const base: BillingAccount = { deviceId: "device", subscriptionId: "sub_test", status: "active", cancelAtPeriodEnd: false, updatedAt: "2026-08-16T05:00:00.000Z" };
    expect(hasManageableSubscription(base)).toBe(true);
    expect(hasManageableSubscription({ ...base, status: "past_due" })).toBe(true);
    expect(hasManageableSubscription({ ...base, status: "pending" })).toBe(true);
    expect(hasManageableSubscription({ ...base, status: "trialing" })).toBe(true);
    expect(hasManageableSubscription({ ...base, status: "canceled" })).toBe(false);
    expect(hasManageableSubscription({ ...base, status: "incomplete_expired" })).toBe(false);
    const status = billingStatus({ ...base, status: "canceled" }, { period: "2026-08", aiRequests: 0, smsMessages: 0, callSeconds: 0 }, config);
    expect(status.hasSubscription).toBe(false);
    expect(status.aiBudget).toMatchObject({ limitUsd: 3, spentUsd: 0, remainingUsd: 3 });
  });

  it("attaches Checkout to the stable account identity instead of one Mac", async () => {
    let requestBody = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ id: "price_test", active: true, type: "recurring", currency: "usd", unit_amount: 999, billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } }));
      requestBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ id: "cs_test", url: "https://checkout.stripe.com/test" }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const paidConfig = { ...config, stripeSecretKey: "sk_test_value", stripePriceId: "price_test" };
    await createCheckoutSession(paidConfig, { deviceId: "device-id", accountId: "account-id", email: "owner@example.com" });
    const body = new URLSearchParams(requestBody);
    expect(body.get("client_reference_id")).toBe("account-id");
    expect(body.get("metadata[accountId]")).toBe("account-id");
    expect(body.get("metadata[deviceId]")).toBe("device-id");
    expect(body.get("subscription_data[metadata][accountId]")).toBe("account-id");
  });

  it("creates immediate paid Checkout without trial or promotion fields even with a future legacy cutoff", async () => {
    let requestBody = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ id: "price_monthly_999", active: true, type: "recurring", currency: "usd", unit_amount: 999, billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } }));
      requestBody = String(init?.body ?? "");
      return new Response(JSON.stringify({ id: "cs_paid", url: "https://checkout.stripe.com/paid" }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const paidConfig = { ...config, freeUntil: new Date("2100-01-01T00:00:00Z"), stripeSecretKey: "sk_test_value", stripePriceId: "price_monthly_999" };
    await createCheckoutSession(paidConfig, { deviceId: "device-id", accountId: "account-id" });
    const body = new URLSearchParams(requestBody);
    expect(body.get("mode")).toBe("subscription");
    expect(body.get("line_items[0][price]")).toBe("price_monthly_999");
    expect(body.get("line_items[0][quantity]")).toBe("1");
    expect(body.get("payment_method_collection")).toBe("always");
    expect(body.get("allow_promotion_codes")).toBe("false");
    expect([...body.keys()].some((key) => /trial|discount/.test(key))).toBe(false);
  });

  it("accepts only a fresh, correctly signed Stripe payload", () => {
    const body = Buffer.from('{"id":"evt_test"}'); const timestamp = 1_800_000_000; const secret = "whsec_test";
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=${signature}`, secret, timestamp)).toBe(true);
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=bad`, secret, timestamp)).toBe(false);
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=${signature}`, secret, timestamp + 301)).toBe(false);
  });

  it("rejects a Stripe price mismatch before creating checkout", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ id: "price_wrong", active: true, type: "recurring", currency: "usd", unit_amount: 499, billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } })));
    await expect(createCheckoutSession({ ...config, stripeSecretKey: "sk_test", stripePriceId: "price_wrong" }, { deviceId: "test" })).rejects.toThrow("Stripe price");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries persisted checkout with identical Stripe parameters and idempotency key", async () => {
    const requests: RequestInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      if (init?.method === "GET") return new Response(JSON.stringify({ id: "price_999", active: true, type: "recurring", currency: "usd", unit_amount: 999, billing_scheme: "per_unit", recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } }));
      requests.push(init!);
      return new Response(JSON.stringify({ id: "cs_same", url: "https://checkout.stripe.com/same" }));
    });
    const checkoutAttempt = { id: "stable-attempt", createdAt: new Date().toISOString(), deviceId: "old-mac", email: "old@example.com", priceId: "price_999" };
    const paidConfig = { ...config, stripeSecretKey: "sk_test", stripePriceId: "price_999" };
    await createCheckoutSession(paidConfig, { deviceId: "old-mac", accountId: "same-account", checkoutAttempt });
    await createCheckoutSession(paidConfig, { deviceId: "new-mac", accountId: "same-account", email: "new@example.com", checkoutAttempt });
    expect(String(requests[0]?.body)).toBe(String(requests[1]?.body));
    expect(new Headers(requests[0]?.headers).get("idempotency-key")).toBe("checkout-stable-attempt");
    expect(new Headers(requests[1]?.headers).get("idempotency-key")).toBe("checkout-stable-attempt");
  });
});
