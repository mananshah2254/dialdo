import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlaneStore } from "../src/control-plane-store.js";

let directory = "";
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = ""; });

describe("managed control-plane store", () => {
  it("enrolls a device without storing or returning its raw credential", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const id = randomUUID(); const token = randomBytes(32).toString("hex");
    const device = store.enroll(id, token, "Alice's Mac");
    expect(device).not.toHaveProperty("token");
    expect(store.authenticate(`${id}.${token}`)).toBe(id);
    expect(store.authenticate(`${id}.${randomBytes(32).toString("hex")}`)).toBeUndefined();
    store.close();
  });

  it("keeps one idempotent phone route per device", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-number-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const id = randomUUID(); const token = randomBytes(32).toString("hex"); store.enroll(id, token, "Bob's Mac");
    const routeToken = randomBytes(32).toString("hex");
    store.assignNumber({ phoneNumber: "+13125550199", twilioSid: "PN-test", deviceId: id, routeToken });
    expect(store.getNumberForDevice(id)?.phoneNumber).toBe("+13125550199");
    expect(store.getNumberByPhone("+13125550199")?.deviceId).toBe(id);
    expect(store.getNumberByRoute(routeToken)?.twilioSid).toBe("PN-test");
    expect(() => store.assignNumber({ phoneNumber: "+13125550200", twilioSid: "PN-second", deviceId: id, routeToken: randomBytes(32).toString("hex") })).toThrow();
    store.close();
  });

  it("persists subscription state, webhook idempotency, and monthly usage", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-billing-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const id = randomUUID(); store.enroll(id, randomBytes(32).toString("hex"), "Paid Mac");
    store.upsertBillingAccount({ deviceId: id, customerId: "cus_test", subscriptionId: "sub_test", status: "active", currentPeriodEnd: "2026-09-16T05:00:00.000Z", cancelAtPeriodEnd: false });
    expect(store.getBillingAccount(id)).toMatchObject({ customerId: "cus_test", subscriptionId: "sub_test", status: "active" });
    expect(store.findBillingAccount({ subscriptionId: "sub_test" })?.deviceId).toBe(id);
    expect(store.recordBillingEvent("evt_test", "customer.subscription.updated")).toBe(true);
    expect(store.recordBillingEvent("evt_test", "customer.subscription.updated")).toBe(false);
    store.incrementMonthlyUsage(id, "ai_requests", 2, "2026-08");
    store.incrementMonthlyUsage(id, "call_seconds", 61, "2026-08");
    expect(store.getMonthlyUsage(id, "2026-08")).toMatchObject({ aiRequests: 2, callSeconds: 61, smsMessages: 0 });
    store.close();
  });

  it("ignores stale Stripe state without resetting the payment grace clock", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-ordering-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const id = randomUUID(); store.enroll(id, randomBytes(32).toString("hex"), "Ordered Mac");
    const pastDue = store.upsertBillingAccount({
      deviceId: id, customerId: "cus_order", subscriptionId: "sub_order", status: "past_due",
      currentPeriodEnd: "2026-09-16T05:00:00.000Z", cancelAtPeriodEnd: false, stripeEventCreated: 200
    });
    const sameStatus = store.upsertBillingAccount({
      deviceId: id, customerId: "cus_order", subscriptionId: "sub_order", status: "past_due",
      currentPeriodEnd: "2026-10-16T05:00:00.000Z", cancelAtPeriodEnd: false, stripeEventCreated: 300
    });
    expect(sameStatus.statusChangedAt).toBe(pastDue.statusChangedAt);
    const stale = store.upsertBillingAccount({
      deviceId: id, customerId: "cus_order", subscriptionId: "sub_order", status: "active",
      currentPeriodEnd: "2026-08-16T05:00:00.000Z", cancelAtPeriodEnd: false, stripeEventCreated: 100
    });
    expect(stale).toMatchObject({ status: "past_due", currentPeriodEnd: "2026-10-16T05:00:00.000Z", stripeEventCreated: 300 });
    const recovered = store.upsertBillingAccount({
      deviceId: id, customerId: "cus_order", subscriptionId: "sub_order", status: "active",
      currentPeriodEnd: "2026-10-16T05:00:00.000Z", cancelAtPeriodEnd: false, stripeEventCreated: 400,
      statusChangedAt: "2026-08-20T05:00:00.000Z"
    });
    expect(recovered.status).toBe("active");
    expect(recovered.statusChangedAt).toBe("2026-08-20T05:00:00.000Z");
    store.close();
  });

  it("keeps cancellation final for equal-time events but accepts a replacement subscription", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-resubscribe-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const id = randomUUID(); store.enroll(id, randomBytes(32).toString("hex"), "Resubscribed Mac");
    store.upsertBillingAccount({ deviceId: id, customerId: "cus_new", subscriptionId: "sub_old", status: "canceled", cancelAtPeriodEnd: false, stripeEventCreated: 500 });
    const sameSecond = store.upsertBillingAccount({ deviceId: id, customerId: "cus_new", subscriptionId: "sub_old", status: "active", cancelAtPeriodEnd: false, stripeEventCreated: 500 });
    expect(sameSecond.status).toBe("canceled");
    const replacement = store.upsertBillingAccount({ deviceId: id, customerId: "cus_new", subscriptionId: "sub_new", status: "active", cancelAtPeriodEnd: false, stripeEventCreated: 600 });
    expect(replacement).toMatchObject({ subscriptionId: "sub_new", status: "active", stripeEventCreated: 600 });
    store.close();
  });

  it("migrates existing billing databases without losing subscription state", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-migration-"));
    const database = new DatabaseSync(path.join(directory, "control-plane.sqlite"));
    database.exec(`
      CREATE TABLE billing_accounts (
        device_id TEXT PRIMARY KEY, customer_id TEXT UNIQUE, subscription_id TEXT UNIQUE, status TEXT,
        current_period_end TEXT, cancel_at_period_end INTEGER NOT NULL DEFAULT 0, email TEXT, updated_at TEXT NOT NULL
      );
      INSERT INTO billing_accounts VALUES(
        'device_old', 'cus_old', 'sub_old', 'active', '2026-09-16T05:00:00.000Z', 0, 'old@example.com', '2026-08-16T05:00:00.000Z'
      );
    `);
    database.close();
    const store = new ControlPlaneStore(directory); await store.load();
    expect(store.getBillingAccount("device_old")).toMatchObject({
      customerId: "cus_old", subscriptionId: "sub_old", status: "active", statusChangedAt: "2026-08-16T05:00:00.000Z"
    });
    store.close();
  });
});
