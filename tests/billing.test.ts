import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { billingEntitlement, billingStatus, checkoutBillingAccount, createCheckoutSession, hasManageableSubscription, subscriptionPeriodEnd, verifyStripeWebhook, type BillingConfig } from "../src/billing.js";
import type { BillingAccount } from "../src/control-plane-store.js";

const config: BillingConfig = {
  enabled: true, freeUntil: new Date("2026-08-16T05:00:00.000Z"), monthlyPriceCents: 999,
  currency: "usd", graceDays: 3, maxAiRequests: 1000, maxSmsMessages: 50, maxCallMinutes: 60,
  publicUrl: "https://voice.example.com"
};
afterEach(() => vi.restoreAllMocks());

describe("billing entitlements", () => {
  it("allows every enrolled Mac through the end of August 15 without a card", () => {
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T04:59:59.999Z"))).toMatchObject({ allowed: true, state: "launch_free" });
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T05:00:00.000Z"))).toMatchObject({ allowed: false, state: "inactive" });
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
    expect(hasManageableSubscription({ ...base, status: "canceled" })).toBe(false);
    expect(hasManageableSubscription({ ...base, status: "incomplete_expired" })).toBe(false);
    expect(billingStatus({ ...base, status: "canceled" }, { period: "2026-08", aiRequests: 0, smsMessages: 0, callSeconds: 0 }, config).hasSubscription).toBe(false);
  });

  it("attaches Checkout to the stable account identity instead of one Mac", async () => {
    let requestBody = "";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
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

  it("accepts only a fresh, correctly signed Stripe payload", () => {
    const body = Buffer.from('{"id":"evt_test"}'); const timestamp = 1_800_000_000; const secret = "whsec_test";
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=${signature}`, secret, timestamp)).toBe(true);
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=bad`, secret, timestamp)).toBe(false);
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=${signature}`, secret, timestamp + 301)).toBe(false);
  });
});
