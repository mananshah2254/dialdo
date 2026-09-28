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
    expect(store.hasApprovedAccess(id)).toBe(false);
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
    expect(store.hasBillingEvent("evt_not_recorded")).toBe(false);
    expect(store.recordBillingEvent("evt_test", "customer.subscription.updated")).toBe(true);
    expect(store.recordBillingEvent("evt_test", "customer.subscription.updated")).toBe(false);
    expect(store.hasBillingEvent("evt_test")).toBe(true);
    expect(store.hasBillingEvent("evt_still_not_recorded")).toBe(false);
    store.incrementMonthlyUsage(id, "ai_requests", 2, "2026-08");
    store.incrementMonthlyUsage(id, "call_seconds", 61, "2026-08");
    store.recordAiSpend(id, 0.125, "2026-08");
    expect(store.getMonthlyUsage(id, "2026-08")).toMatchObject({ aiRequests: 2, callSeconds: 61, smsMessages: 0, aiEstimatedUsd: 0.125 });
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
    const delayedOld = store.upsertBillingAccount({ deviceId: id, customerId: "cus_new", subscriptionId: "sub_old", status: "canceled", cancelAtPeriodEnd: false, stripeEventCreated: 700 });
    expect(delayedOld).toMatchObject({ subscriptionId: "sub_new", status: "active", stripeEventCreated: 600 });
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

  it("grandfathers accounts that were active before the invitation gate", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-access-migration-"));
    const database = new DatabaseSync(path.join(directory, "control-plane.sqlite"));
    database.exec(`
      CREATE TABLE accounts (
        id TEXT PRIMARY KEY, google_subject TEXT NOT NULL UNIQUE, email TEXT NOT NULL, name TEXT NOT NULL,
        picture TEXT, terms_version TEXT, terms_accepted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE devices (
        id TEXT PRIMARY KEY, label TEXT NOT NULL, token_hash BLOB NOT NULL, account_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, last_seen_at TEXT
      );
      INSERT INTO accounts VALUES(
        'account_old', 'google_old', 'old@example.com', 'Existing Owner', NULL,
        '2026-07-16', '2026-07-16T12:00:00.000Z', '2026-07-16T12:00:00.000Z', '2026-07-16T12:00:00.000Z'
      );
      INSERT INTO devices VALUES(
        'device_old', 'Existing Mac', X'00', 'account_old', 1, '2026-07-16T12:00:00.000Z', NULL
      );
    `);
    database.close();
    const store = new ControlPlaneStore(directory); await store.load();
    expect(store.getAccount("account_old")).toMatchObject({ accessApproved: true });
    expect(store.hasApprovedAccess("device_old")).toBe(true);
    store.close();
  });

  it("pairs a verified Google account to a Mac without storing the raw device token", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-account-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const deviceId = randomUUID(); const deviceToken = randomBytes(32).toString("hex"); const state = randomBytes(32).toString("base64url");
    const attempt = store.createAuthAttempt({ deviceId, deviceToken, label: "Account Mac", state, codeVerifier: "verifier" });
    expect(store.getAuthAttemptStatus(attempt.id, attempt.secret)).toEqual({ status: "pending" });
    const account = store.completeAuthAttempt(state, { subject: "google-user-1", email: "owner@example.com", name: "Owner" });
    expect(account.accessApproved).toBe(true);
    expect(store.hasApprovedAccess(deviceId)).toBe(true);
    expect(store.getAuthAttemptStatus(attempt.id, attempt.secret)).toMatchObject({ status: "complete", account: { id: account.id, email: "owner@example.com" } });
    expect(store.authenticate(`${deviceId}.${deviceToken}`)).toBe(deviceId);
    expect(store.getAccountForDevice(deviceId)).toMatchObject({ id: account.id, name: "Owner" });
    expect(store.approveAccountAccess(deviceId)).toMatchObject({ id: account.id, accessApproved: true });
    expect(store.hasApprovedAccess(deviceId)).toBe(true);
    expect(store.getAuthAttemptStatus(attempt.id, randomBytes(32).toString("base64url"))).toBeUndefined();
    store.close();
  });

  it("reuses pending checkout across retries, restart and replacement Mac without overlapping payment windows", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-checkout-attempt-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const deviceId = randomUUID(); const token = randomBytes(32).toString("hex"); const state = randomUUID();
    store.createAuthAttempt({ deviceId, deviceToken: token, label: "First", state, codeVerifier: "test" });
    store.completeAuthAttempt(state, { subject: "checkout-owner", email: "first@example.com", name: "Owner" });
    const now = new Date();
    const first = store.getOrCreateCheckoutAttempt(deviceId, "price_999", undefined, now);
    expect(store.getOrCreateCheckoutAttempt(deviceId, "price_999", "different@example.com", now)).toEqual(first);
    store.close();
    const restarted = new ControlPlaneStore(directory); await restarted.load();
    const nextId = randomUUID(); const nextState = randomUUID();
    restarted.createAuthAttempt({ deviceId: nextId, deviceToken: randomBytes(32).toString("hex"), label: "Replacement", state: nextState, codeVerifier: "test" });
    restarted.completeAuthAttempt(nextState, { subject: "checkout-owner", email: "new@example.com", name: "Owner" });
    expect(restarted.hasApprovedAccess(deviceId)).toBe(false);
    expect(restarted.getOrCreateCheckoutAttempt(nextId, "price_999", undefined, new Date(now.getTime() + 31 * 60_000))).toEqual(first);
    const fresh = restarted.getOrCreateCheckoutAttempt(nextId, "price_999", undefined, new Date(now.getTime() + 32 * 60_000));
    expect(fresh.id).not.toBe(first.id);
    expect(fresh.deviceId).toBe(nextId);
    restarted.close();
  });

  it("moves the account number, subscription, and usage to a replacement Mac", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-control-plane-account-transfer-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const oldId = randomUUID(); const oldToken = randomBytes(32).toString("hex"); const firstState = randomBytes(32).toString("base64url");
    store.createAuthAttempt({ deviceId: oldId, deviceToken: oldToken, label: "Old Mac", state: firstState, codeVerifier: "first" });
    const account = store.completeAuthAttempt(firstState, { subject: "google-user-transfer", email: "owner@example.com", name: "Owner" });
    store.approveAccountAccess(oldId);
    store.assignNumber({ phoneNumber: "+13125550333", twilioSid: "PN-transfer", deviceId: oldId, routeToken: randomBytes(32).toString("hex") });
    store.upsertBillingAccount({ deviceId: oldId, accountId: account.id, customerId: "cus_transfer", subscriptionId: "sub_transfer", status: "active", cancelAtPeriodEnd: false });
    store.incrementMonthlyUsage(oldId, "ai_requests", 7, "2026-08");

    const newId = randomUUID(); const newToken = randomBytes(32).toString("hex"); const secondState = randomBytes(32).toString("base64url");
    store.createAuthAttempt({ deviceId: newId, deviceToken: newToken, label: "New Mac", state: secondState, codeVerifier: "second" });
    store.completeAuthAttempt(secondState, { subject: "google-user-transfer", email: "new-address@example.com", name: "Owner Updated" });

    expect(store.authenticate(`${oldId}.${oldToken}`)).toBeUndefined();
    expect(store.authenticate(`${newId}.${newToken}`)).toBe(newId);
    expect(store.hasApprovedAccess(newId)).toBe(true);
    expect(store.getNumberForDevice(oldId)).toBeUndefined();
    expect(store.getNumberForDevice(newId)?.phoneNumber).toBe("+13125550333");
    expect(store.getBillingAccount(newId)).toMatchObject({ accountId: account.id, customerId: "cus_transfer", subscriptionId: "sub_transfer", status: "active" });
    expect(store.findBillingAccount({ subscriptionId: "sub_transfer" })?.deviceId).toBe(newId);
    expect(store.getMonthlyUsage(newId, "2026-08").aiRequests).toBe(7);
    store.close();

    const restarted = new ControlPlaneStore(directory); await restarted.load();
    expect(restarted.authenticate(`${newId}.${newToken}`)).toBe(newId);
    expect(restarted.getAccountForDevice(newId)).toMatchObject({ id: account.id, email: "new-address@example.com" });
    expect(restarted.getNumberForDevice(newId)?.phoneNumber).toBe("+13125550333");
    expect(restarted.getBillingAccount(newId)).toMatchObject({ customerId: "cus_transfer", subscriptionId: "sub_transfer", status: "active" });
    expect(restarted.getMonthlyUsage(newId, "2026-08").aiRequests).toBe(7);
    restarted.close();
  });
});
