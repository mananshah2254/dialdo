import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { billingEntitlement, verifyStripeWebhook, type BillingConfig } from "../src/billing.js";

const config: BillingConfig = {
  enabled: true, freeUntil: new Date("2026-08-16T05:00:00.000Z"), monthlyPriceCents: 499,
  currency: "usd", graceDays: 3, maxAiRequests: 1000, maxSmsMessages: 50, maxCallMinutes: 60,
  publicUrl: "https://voice.example.com"
};

describe("billing entitlements", () => {
  it("allows every enrolled Mac through the end of August 15 without a card", () => {
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T04:59:59.999Z"))).toMatchObject({ allowed: true, state: "launch_free" });
    expect(billingEntitlement(undefined, config, new Date("2026-08-16T05:00:00.000Z"))).toMatchObject({ allowed: false, state: "inactive" });
  });

  it("allows active subscriptions and gives past-due accounts only the configured grace period", () => {
    const base = { deviceId: "device", cancelAtPeriodEnd: false, updatedAt: "2026-08-16T05:00:00.000Z" };
    expect(billingEntitlement({ ...base, status: "active", currentPeriodEnd: "2026-09-16T05:00:00.000Z" }, config, new Date("2026-08-20T00:00:00Z"))).toMatchObject({ allowed: true, state: "active" });
    expect(billingEntitlement({ ...base, status: "past_due", currentPeriodEnd: "2026-08-16T05:00:00.000Z" }, config, new Date("2026-08-18T00:00:00Z"))).toMatchObject({ allowed: true, state: "grace" });
    expect(billingEntitlement({ ...base, status: "past_due", currentPeriodEnd: "2026-08-16T05:00:00.000Z" }, config, new Date("2026-08-20T00:00:00Z"))).toMatchObject({ allowed: false, state: "inactive" });
  });

  it("accepts only a fresh, correctly signed Stripe payload", () => {
    const body = Buffer.from('{"id":"evt_test"}'); const timestamp = 1_800_000_000; const secret = "whsec_test";
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=${signature}`, secret, timestamp)).toBe(true);
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=bad`, secret, timestamp)).toBe(false);
    expect(verifyStripeWebhook(body, `t=${timestamp},v1=${signature}`, secret, timestamp + 301)).toBe(false);
  });
});
