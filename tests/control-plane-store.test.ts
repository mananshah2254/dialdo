import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ControlPlaneStore } from "../src/control-plane-store.js";

let directory = "";
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = ""; });

describe("managed control-plane store", () => {
  it("enrolls a device without storing or returning its raw credential", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "callpilot-control-plane-"));
    const store = new ControlPlaneStore(directory); await store.load();
    const id = randomUUID(); const token = randomBytes(32).toString("hex");
    const device = store.enroll(id, token, "Alice's Mac");
    expect(device).not.toHaveProperty("token");
    expect(store.authenticate(`${id}.${token}`)).toBe(id);
    expect(store.authenticate(`${id}.${randomBytes(32).toString("hex")}`)).toBeUndefined();
    store.close();
  });

  it("keeps one idempotent phone route per device", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "callpilot-control-plane-number-"));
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
    directory = await mkdtemp(path.join(os.tmpdir(), "callpilot-control-plane-billing-"));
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
});
