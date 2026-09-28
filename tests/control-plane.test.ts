import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { createControlPlane } from "../src/control-plane.js";
import type { ControlPlaneStore } from "../src/control-plane-store.js";

function pair(store: ControlPlaneStore, deviceId: string, deviceToken: string, paid = false) {
  const state = randomUUID();
  store.createAuthAttempt({ deviceId, deviceToken, label: "Test Mac", state, codeVerifier: "test" });
  store.completeAuthAttempt(state, { subject: deviceId, email: "owner@example.com", name: "Owner" });
  if (paid) store.upsertBillingAccount({ deviceId, subscriptionId: `sub_${deviceId}`, status: "active", currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(), cancelAtPeriodEnd: false });
}

let directory = "";
afterEach(async () => { if (directory) await rm(directory, { recursive: true, force: true }); directory = ""; });

describe("managed control plane", () => {
  it("pairs a paid Google account and accepts only its outbound authenticated relay", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-gateway-test-"));
    const enrollmentCode = "test-installation-code"; const deviceId = randomUUID(); const deviceToken = randomBytes(32).toString("hex");
    const created = await createControlPlane({
      PORT: 8080, CONTROL_PLANE_PUBLIC_URL: "https://voice.example.com", CONTROL_PLANE_DATA_DIR: directory, BILLING_ENABLED: "true",
      CONTROL_PLANE_ENROLLMENT_CODE: enrollmentCode, CONTROL_PLANE_AI_RPM: 10, CONTROL_PLANE_MAX_CALL_SECONDS: 300,
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "a".repeat(32), TWILIO_WEBHOOK_AUTH_TOKEN: "b".repeat(32), OPENAI_API_KEY: "sk-test"
    });
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port; const origin = `http://127.0.0.1:${port}`;
    try {
      const health = await fetch(`${origin}/health`);
      expect(health.status).toBe(200);
      expect(health.headers.get("strict-transport-security")).toContain("max-age=31536000");
      expect(health.headers.get("x-content-type-options")).toBe("nosniff");
      expect(health.headers.get("x-frame-options")).toBe("DENY");
      expect(health.headers.get("cache-control")).toBe("no-store");
      expect(health.headers.get("x-powered-by")).toBeNull();
      const denied = await fetch(`${origin}/v1/enroll`, { method: "POST", headers: { "content-type": "application/json", "x-enrollment-code": "wrong-code-value" }, body: JSON.stringify({ deviceId, deviceToken, label: "Test Mac" }) });
      expect(denied.status).toBe(410);
      const enrolled = await fetch(`${origin}/v1/enroll`, { method: "POST", headers: { "content-type": "application/json", "x-enrollment-code": enrollmentCode }, body: JSON.stringify({ deviceId, deviceToken, label: "Test Mac" }) });
      expect(enrolled.status).toBe(410);
      pair(created.store, deviceId, deviceToken, true);
      const unauthorized = await fetch(`${origin}/v1/device`); expect(unauthorized.status).toBe(401);
      const unauthorizedAccess = await fetch(`${origin}/v1/access/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: enrollmentCode }) });
      expect(unauthorizedAccess.status).toBe(401);
      const unauthorizedGoogle = await fetch(`${origin}/v1/google/start`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(unauthorizedGoogle.status).toBe(401);
      const missing = await fetch(`${origin}/v1/does-not-exist`);
      expect(missing.status).toBe(404); expect(await missing.json()).toEqual({ error: "Endpoint not found." });
      const blockedModel = await fetch(`${origin}/v1/openai/responses`, {
        method: "POST", headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "unrestricted-expensive-model", input: "test" })
      });
      expect(blockedModel.status).toBe(400);

      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/device-relay`, { headers: { authorization: `Bearer ${deviceId}.${deviceToken}` } });
      await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
      const state = await fetch(`${origin}/v1/device`, { headers: { authorization: `Bearer ${deviceId}.${deviceToken}` } });
      expect(await state.json()).toMatchObject({ online: true, accessApproved: true, device: { id: deviceId, label: "Test Mac" } });
      socket.close(); await new Promise<void>((resolve) => socket.once("close", () => resolve()));
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });

  it("never permits code-based enrollment, even with a valid legacy code", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-gateway-rate-limit-test-"));
    const created = await createControlPlane({
      PORT: 8080, CONTROL_PLANE_PUBLIC_URL: "https://voice.example.com", CONTROL_PLANE_DATA_DIR: directory, BILLING_ENABLED: "true",
      CONTROL_PLANE_ENROLLMENT_CODE: "correct-installation-code", CONTROL_PLANE_ACCESS_CODE: "private-invite-code", CONTROL_PLANE_AI_RPM: 10, CONTROL_PLANE_MAX_CALL_SECONDS: 300,
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "a".repeat(32), TWILIO_WEBHOOK_AUTH_TOKEN: "b".repeat(32), OPENAI_API_KEY: "sk-test"
    });
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port; const origin = `http://127.0.0.1:${port}`;
    try {
      const body = JSON.stringify({ deviceId: randomUUID(), deviceToken: randomBytes(32).toString("hex"), label: "Test Mac" });
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const denied = await fetch(`${origin}/v1/enroll`, { method: "POST", headers: { "content-type": "application/json", "x-enrollment-code": `wrong-code-${attempt}` }, body });
        expect(denied.status).toBe(410);
      }
      const limited = await fetch(`${origin}/v1/enroll`, { method: "POST", headers: { "content-type": "application/json", "x-enrollment-code": "another-wrong-code" }, body });
      expect(limited.status).toBe(410);
      expect(await limited.json()).toMatchObject({ signInRequired: true });
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });

  it("requires no invitation after Google sign-in but still requires payment", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-account-access-rate-limit-test-"));
    const deviceId = randomUUID(); const deviceToken = randomBytes(32).toString("hex"); const state = randomBytes(32).toString("base64url");
    const created = await createControlPlane({
      PORT: 8080, CONTROL_PLANE_PUBLIC_URL: "https://voice.example.com", CONTROL_PLANE_DATA_DIR: directory, BILLING_ENABLED: "true",
      CONTROL_PLANE_ENROLLMENT_CODE: "legacy-enrollment-code", CONTROL_PLANE_ACCESS_CODE: "private-invite-code", CONTROL_PLANE_AI_RPM: 10, CONTROL_PLANE_MAX_CALL_SECONDS: 300,
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "a".repeat(32), OPENAI_API_KEY: "sk-test"
    });
    created.store.createAuthAttempt({ deviceId, deviceToken, label: "New Mac", state, codeVerifier: "verifier" });
    created.store.completeAuthAttempt(state, { subject: "google-rate-limit", email: "new@example.com", name: "New User" });
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port; const origin = `http://127.0.0.1:${port}`;
    try {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const denied = await fetch(`${origin}/v1/access/verify`, {
          method: "POST", headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
          body: JSON.stringify({ code: `wrong-${attempt}` })
        });
        expect(denied.status).toBe(200);
        expect(await denied.json()).toMatchObject({ approved: true, accessRequired: false, billing: { allowed: false } });
      }
      const limited = await fetch(`${origin}/v1/access/verify`, {
        method: "POST", headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: "{}"
      });
      expect(limited.status).toBe(200);
      expect(await limited.json()).toMatchObject({ approved: true, billing: { allowed: false } });
      for (const endpoint of ["/v1/claim-number", "/v1/twilio/messages", "/v1/openai/responses", "/v1/artifacts"]) {
        const denied = await fetch(`${origin}${endpoint}`, { method: "POST", headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" }, body: "{}" });
        expect(denied.status).toBe(402);
      }
      const socket = new WebSocket(`ws://127.0.0.1:${port}/v1/device-relay`, { headers: { authorization: `Bearer ${deviceId}.${deviceToken}` } });
      await new Promise<void>((resolve, reject) => { socket.once("error", () => resolve()); socket.once("open", () => { socket.close(); reject(new Error("Unpaid relay opened")); }); });
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });

  it("fails closed after the launch period when a device has no paid subscription", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-gateway-entitlement-test-"));
    const deviceId = randomUUID(); const deviceToken = randomBytes(32).toString("hex");
    const created = await createControlPlane({
      PORT: 8080, CONTROL_PLANE_PUBLIC_URL: "https://voice.example.com", CONTROL_PLANE_DATA_DIR: directory,
      CONTROL_PLANE_ENROLLMENT_CODE: "correct-installation-code", CONTROL_PLANE_ACCESS_CODE: "private-invite-code", CONTROL_PLANE_AI_RPM: 10, CONTROL_PLANE_MAX_CALL_SECONDS: 300,
      BILLING_ENABLED: "true", BILLING_FREE_UNTIL: new Date("2020-01-01T00:00:00.000Z"),
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "a".repeat(32), OPENAI_API_KEY: "sk-test"
    });
    pair(created.store, deviceId, deviceToken);
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port; const origin = `http://127.0.0.1:${port}`;
    try {
      const response = await fetch(`${origin}/v1/openai/responses`, {
        method: "POST", headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.4-nano", input: "test" })
      });
      expect(response.status).toBe(402);
      expect(await response.json()).toMatchObject({ billing: { allowed: false, state: "inactive", monthlyPriceCents: 999 } });
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });

  it("starts a PKCE-protected Google account sign-in for an unpaired Mac", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-gateway-google-auth-test-"));
    const deviceId = randomUUID(); const deviceToken = randomBytes(32).toString("hex");
    const created = await createControlPlane({
      PORT: 8080, CONTROL_PLANE_PUBLIC_URL: "https://voice.example.com", CONTROL_PLANE_DATA_DIR: directory, BILLING_ENABLED: "true",
      CONTROL_PLANE_ENROLLMENT_CODE: "correct-installation-code", CONTROL_PLANE_ACCESS_CODE: "private-invite-code", CONTROL_PLANE_AI_RPM: 10, CONTROL_PLANE_MAX_CALL_SECONDS: 300,
      GOOGLE_AUTH_CLIENT_ID: "test.apps.googleusercontent.com", GOOGLE_AUTH_CLIENT_SECRET: "test-google-secret",
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`, TWILIO_AUTH_TOKEN: "a".repeat(32), OPENAI_API_KEY: "sk-test"
    });
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port; const origin = `http://127.0.0.1:${port}`;
    try {
      const started = await fetch(`${origin}/v1/auth/google/start`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId, deviceToken, label: "New Mac", acceptTerms: true })
      });
      expect(started.status).toBe(201);
      const attempt = await started.json() as { attemptId: string; secret: string; url: string };
      expect(new URL(attempt.url).searchParams.get("redirect_uri")).toBe("https://voice.example.com/v1/auth/google/callback");
      const status = await fetch(`${origin}/v1/auth/google/status`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ attemptId: attempt.attemptId, secret: attempt.secret })
      });
      expect(await status.json()).toEqual({ status: "pending" });

      const state = new URL(attempt.url).searchParams.get("state")!;
      created.store.completeAuthAttempt(state, { subject: "google-user-1", email: "owner@example.com", name: "Owner" });
      const pendingAccess = await fetch(`${origin}/v1/google/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: "{}"
      });
      expect(pendingAccess.status).toBe(402);
      expect(await pendingAccess.json()).toMatchObject({ billing: { allowed: false } });

      const wrongAccess = await fetch(`${origin}/v1/access/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "wrong-code" })
      });
      expect(wrongAccess.status).toBe(200);
      const approvedAccess = await fetch(`${origin}/v1/access/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ code: "private-invite-code" })
      });
      expect(approvedAccess.status).toBe(200);
      expect(await approvedAccess.json()).toMatchObject({ approved: true, account: { accessApproved: true } });
      created.store.upsertBillingAccount({ deviceId, subscriptionId: "sub_workspace", status: "active", currentPeriodEnd: new Date(Date.now() + 86400_000).toISOString(), cancelAtPeriodEnd: false });

      const workspace = await fetch(`${origin}/v1/google/start`, {
        method: "POST",
        headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: "{}"
      });
      expect(workspace.status).toBe(201);
      const workspaceAttempt = await workspace.json() as { attemptId: string; secret: string; url: string };
      const workspaceUrl = new URL(workspaceAttempt.url);
      expect(workspaceUrl.searchParams.get("redirect_uri")).toBe("https://voice.example.com/v1/auth/google/callback");
      expect(workspaceUrl.searchParams.get("scope")).toContain("gmail.send");
      expect(workspaceUrl.searchParams.get("scope")).toContain("calendar.events");
      const workspaceStatus = await fetch(`${origin}/v1/google/status`, {
        method: "POST",
        headers: { authorization: `Bearer ${deviceId}.${deviceToken}`, "content-type": "application/json" },
        body: JSON.stringify({ attemptId: workspaceAttempt.attemptId, secret: workspaceAttempt.secret })
      });
      expect(await workspaceStatus.json()).toEqual({ status: "pending" });
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });

  it("routes Stripe subscription state to the active replacement Mac and survives a gateway restart", async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "dialdo-gateway-account-billing-test-"));
    const sharedOptions = {
      PORT: 8080,
      CONTROL_PLANE_PUBLIC_URL: "https://voice.example.com",
      CONTROL_PLANE_DATA_DIR: directory,
      CONTROL_PLANE_ENROLLMENT_CODE: "correct-installation-code",
      CONTROL_PLANE_ACCESS_CODE: "private-invite-code",
      CONTROL_PLANE_AI_RPM: 10,
      CONTROL_PLANE_MAX_CALL_SECONDS: 300,
      BILLING_ENABLED: "true" as const,
      BILLING_FREE_UNTIL: new Date("2020-01-01T00:00:00.000Z"),
      BILLING_MONTHLY_PRICE_CENTS: 999,
      STRIPE_SECRET_KEY: "sk_test_value",
      STRIPE_PRICE_ID: "price_test_value",
      STRIPE_WEBHOOK_SECRET: "whsec_test_value",
      TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
      TWILIO_AUTH_TOKEN: "a".repeat(32),
      OPENAI_API_KEY: "sk-test"
    };
    const created = await createControlPlane(sharedOptions);
    const oldId = randomUUID(); const oldToken = randomBytes(32).toString("hex"); const oldState = randomBytes(32).toString("base64url");
    created.store.createAuthAttempt({ deviceId: oldId, deviceToken: oldToken, label: "Old Mac", state: oldState, codeVerifier: "old" });
    const account = created.store.completeAuthAttempt(oldState, { subject: "google-paid-user", email: "paid@example.com", name: "Paid User" });
    created.store.approveAccountAccess(oldId);
    const newId = randomUUID(); const newToken = randomBytes(32).toString("hex"); const newState = randomBytes(32).toString("base64url");
    created.store.createAuthAttempt({ deviceId: newId, deviceToken: newToken, label: "Replacement Mac", state: newState, codeVerifier: "new" });
    created.store.completeAuthAttempt(newState, { subject: "google-paid-user", email: "paid@example.com", name: "Paid User" });
    expect(created.store.getActiveDeviceForAccount(account.id)).toBe(newId);
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port; const origin = `http://127.0.0.1:${port}`;
    const event = {
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      type: "customer.subscription.updated",
      created: Math.floor(Date.now() / 1000),
      data: { object: {
        id: "sub_account_recovery",
        customer: "cus_account_recovery",
        status: "active",
        cancel_at_period_end: false,
        metadata: { accountId: account.id, deviceId: oldId },
        // Keep this subscription active relative to the test run date. A fixed
        // date silently turned this paid-account recovery test into an expired
        // subscription test after September 2026.
        items: { data: [{ current_period_end: Math.floor((Date.now() + 30 * 86_400_000) / 1000) }] }
      } }
    };
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", sharedOptions.STRIPE_WEBHOOK_SECRET).update(`${event.created}.${body}`).digest("hex");
    try {
      expect(created.store.hasBillingEvent(event.id)).toBe(false);
      const webhook = await fetch(`${origin}/v1/stripe/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": `t=${event.created},v1=${signature}` },
        body
      });
      expect(webhook.status).toBe(200);
      expect(await webhook.json()).toEqual({ received: true });
      expect(created.store.findBillingAccount({ subscriptionId: "sub_account_recovery" })?.deviceId).toBe(newId);
      const duplicate = await fetch(`${origin}/v1/stripe/webhook`, {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": `t=${event.created},v1=${signature}` },
        body
      });
      expect(await duplicate.json()).toEqual({ received: true, duplicate: true });
      const billing = await fetch(`${origin}/v1/billing`, { headers: { authorization: `Bearer ${newId}.${newToken}` } });
      expect(await billing.json()).toMatchObject({ allowed: true, state: "active", monthlyPriceCents: 999, hasSubscription: true });
      const oldBilling = await fetch(`${origin}/v1/billing`, { headers: { authorization: `Bearer ${oldId}.${oldToken}` } });
      expect(oldBilling.status).toBe(401);
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }

    const restarted = await createControlPlane(sharedOptions);
    await new Promise<void>((resolve) => restarted.server.listen(0, "127.0.0.1", resolve));
    const restartedOrigin = `http://127.0.0.1:${(restarted.server.address() as AddressInfo).port}`;
    try {
      const billing = await fetch(`${restartedOrigin}/v1/billing`, { headers: { authorization: `Bearer ${newId}.${newToken}` } });
      expect(await billing.json()).toMatchObject({ allowed: true, state: "active", monthlyPriceCents: 999, hasSubscription: true });
    } finally {
      await new Promise<void>((resolve) => restarted.server.close(() => resolve())); restarted.store.close();
    }
  });
});
