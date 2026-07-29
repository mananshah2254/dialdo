import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { provisionDedicatedNumber, type PhoneInventory } from "../src/phone-provisioning.js";
import { createApp } from "../src/server.js";

const folders: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

function fakeInventory(overrides: Partial<PhoneInventory> = {}) {
  const calls = { configured: [] as Array<[string, string]>, purchased: [] as Array<[string, string]>, released: [] as string[], searches: 0 };
  const inventory: PhoneInventory = {
    listOwned: async () => [],
    configureOwned: async (sid, url) => { calls.configured.push([sid, url]); },
    search: async () => { calls.searches += 1; return [{ phoneNumber: "+13125550199" }]; },
    purchase: async (number, url) => { calls.purchased.push([number, url]); return { sid: "PN-new", phoneNumber: number }; },
    release: async (sid) => { calls.released.push(sid); },
    ...overrides
  };
  return { inventory, calls };
}

describe("dedicated phone onboarding", () => {
  it("reuses a matching unassigned owned number before purchasing", async () => {
    const { inventory, calls } = fakeInventory({
      listOwned: async () => [
        { sid: "PN-assigned", phoneNumber: "+13125550101", voice: true, sms: true },
        { sid: "PN-reusable", phoneNumber: "+13125550102", voice: true, sms: true }
      ]
    });
    const result = await provisionDedicatedNumber(inventory, { areaCode: 312, assignedNumbers: ["+13125550101"], publicBaseUrl: "https://voice.example.com/" });
    expect(result).toEqual({ sid: "PN-reusable", phoneNumber: "+13125550102", purchased: false });
    expect(calls.configured).toEqual([["PN-reusable", "https://voice.example.com/twilio/voice"]]);
    expect(calls.purchased).toHaveLength(0); expect(calls.searches).toBe(0);
  });

  it("reuses a safe unassigned owned number from another area before buying", async () => {
    const { inventory, calls } = fakeInventory({
      listOwned: async () => [
        { sid: "PN-other-app", phoneNumber: "+12125550100", voice: true, sms: true, voiceUrl: "https://other.example.com/twilio/voice" },
        { sid: "PN-sms-app", phoneNumber: "+13125550101", voice: true, sms: true, smsUrl: "https://other.example.com/twilio/sms" },
        { sid: "PN-reusable", phoneNumber: "+17735550102", voice: true, sms: true }
      ]
    });
    const result = await provisionDedicatedNumber(inventory, { areaCode: 312, assignedNumbers: [], publicBaseUrl: "https://voice.example.com" });
    expect(result).toEqual({ sid: "PN-reusable", phoneNumber: "+17735550102", purchased: false });
    expect(calls.configured).toEqual([["PN-reusable", "https://voice.example.com/twilio/voice"]]);
    expect(calls.searches).toBe(0);
  });

  it("falls back to any available US number when the preferred area is empty", async () => {
    const searched: Array<number | undefined> = [];
    const { inventory, calls } = fakeInventory({
      search: async (areaCode) => { searched.push(areaCode); return areaCode ? [] : [{ phoneNumber: "+12125550199" }]; }
    });
    const result = await provisionDedicatedNumber(inventory, { areaCode: 312, assignedNumbers: [], publicBaseUrl: "https://voice.example.com" });
    expect(result).toEqual({ sid: "PN-new", phoneNumber: "+12125550199", purchased: true });
    expect(searched).toEqual([312, undefined]);
    expect(calls.purchased).toEqual([["+12125550199", "https://voice.example.com/twilio/voice"]]);
  });

  it("creates the profile and purchases a configured number as one request", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "dialdo-quick-user-data-")); folders.push(dataDir);
    const workspace = await mkdtemp(path.join(os.tmpdir(), "dialdo-quick-user-workspace-")); folders.push(workspace);
    const { inventory, calls } = fakeInventory();
    const created = await createApp({
      ...config, dataDir, publicBaseUrl: "https://voice.example.com",
      twilio: { ...config.twilio, accountSid: `AC${"c".repeat(32)}`, authToken: "test-token" }
    }, undefined, { createPhoneInventory: () => inventory });
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve));
    const port = (created.server.address() as AddressInfo).port;
    try {
      const payload = {
        id: "new-user", name: "New User", workspaceRoot: workspace, allowedCallers: ["+13125550101"],
        pin: "2468", notifyChannel: "none", notifyTo: "", model: "gpt-5.6-terra", areaCode: 312,
        confirmPurchase: true, requestId: "b93511dc-3a3d-4acf-8cb0-a6717a41693f"
      };
      const response = await fetch(`http://127.0.0.1:${port}/api/users/quick-onboard`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
      });
      const body = await response.json() as { phoneNumber: string; purchased: boolean; user: { id: string; pinHash?: string } };
      expect(response.status).toBe(201); expect(body).toMatchObject({ phoneNumber: "+13125550199", purchased: true, user: { id: "new-user" } });
      expect(body.user).not.toHaveProperty("pinHash"); expect(created.store.getUser("new-user")?.phoneNumber).toBe("+13125550199");
      expect(calls.purchased).toEqual([["+13125550199", "https://voice.example.com/twilio/voice"]]);
      const retry = await fetch(`http://127.0.0.1:${port}/api/users/quick-onboard`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      expect(retry.status).toBe(200); expect(calls.purchased).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  }, 15_000);

  it("does not purchase when the requested area code has no inventory", async () => {
    const { inventory, calls } = fakeInventory({ search: async () => { calls.searches += 1; return []; } });
    await expect(provisionDedicatedNumber(inventory, { areaCode: 312, assignedNumbers: [], publicBaseUrl: "https://voice.example.com" })).rejects.toMatchObject({ statusCode: 404 });
    expect(calls.purchased).toHaveLength(0); expect(calls.searches).toBe(2);
  });

  it("enrolls a managed Mac and claims its number without exposing provider keys", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "dialdo-managed-user-data-")); folders.push(dataDir);
    const workspace = await mkdtemp(path.join(os.tmpdir(), "dialdo-managed-user-workspace-")); folders.push(workspace);
    const deviceId = "2f4d8820-7f75-4a04-9e60-63537f099c66"; const deviceToken = "d".repeat(64); const actualFetch = globalThis.fetch;
    const remoteCalls: Array<{ url: string; headers: Headers; body: string }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith("https://voice.example.com/")) return actualFetch(input, init);
      remoteCalls.push({ url, headers: new Headers(init?.headers), body: String(init?.body ?? "") });
      if (url.endsWith("/v1/device")) return new Response(JSON.stringify({ error: "Invalid device credential." }), { status: 401, headers: { "content-type": "application/json" } });
      if (url.endsWith("/v1/enroll")) return new Response(JSON.stringify({ deviceId, enrolled: true }), { status: 201, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ phoneNumber: "+13125550222", purchased: true, existing: false }), { status: 201, headers: { "content-type": "application/json" } });
    });
    const runtime = {
      state: () => ({ phoneMode: "managed" }), saveSettings: async () => undefined, chooseDirectory: async () => undefined,
      setLaunchAtLogin: () => undefined, restart: () => undefined,
      managedConfiguration: () => ({ controlPlaneUrl: "https://voice.example.com", deviceId, deviceToken })
    };
    const created = await createApp({ ...config, dataDir, phoneMode: "managed", controlPlane: { url: undefined, deviceId: undefined, deviceToken: undefined } }, runtime);
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve)); const port = (created.server.address() as AddressInfo).port;
    try {
      const response = await actualFetch(`http://127.0.0.1:${port}/api/users/quick-onboard`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          id: "managed-user", name: "Managed User", workspaceRoot: workspace, allowedCallers: ["+13125550101"], pin: "2468",
          notifyChannel: "none", notifyTo: "", model: "gpt-5.6-terra", areaCode: 312, confirmPurchase: true,
          enrollmentCode: "one-time-invite", requestId: "36b1cd54-fd43-4bf3-98a1-b46c7f1d3da1"
        })
      });
      expect(response.status).toBe(201); expect(await response.json()).toMatchObject({ phoneNumber: "+13125550222", purchased: true });
      expect(created.store.getUser("managed-user")?.phoneNumber).toBe("+13125550222");
      expect(remoteCalls).toHaveLength(3);
      expect(remoteCalls[1]?.headers.get("x-enrollment-code")).toBe("one-time-invite");
      expect(remoteCalls[2]?.headers.get("authorization")).toBe(`Bearer ${deviceId}.${deviceToken}`);
      expect(remoteCalls.map((call) => call.body).join(" ")).not.toContain("sk-");
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });

  it("claims a number for a Google-paired Mac without asking for an invitation code", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "dialdo-google-user-data-")); folders.push(dataDir);
    const workspace = await mkdtemp(path.join(os.tmpdir(), "dialdo-google-user-workspace-")); folders.push(workspace);
    const deviceId = randomUUID(); const deviceToken = randomBytes(32).toString("hex"); const actualFetch = globalThis.fetch;
    const remoteCalls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (!url.startsWith("https://voice.example.com/")) return actualFetch(input, init);
      remoteCalls.push(url);
      if (url.endsWith("/v1/device")) return new Response(JSON.stringify({ device: { id: deviceId }, account: { email: "owner@example.com" } }), { status: 200, headers: { "content-type": "application/json" } });
      if (url.endsWith("/v1/claim-number")) return new Response(JSON.stringify({ phoneNumber: "+13125550444", purchased: false, existing: true }), { status: 200, headers: { "content-type": "application/json" } });
      return new Response(JSON.stringify({ error: "Unexpected request" }), { status: 500, headers: { "content-type": "application/json" } });
    });
    const runtime = {
      state: () => ({ phoneMode: "managed" }), saveSettings: async () => undefined, chooseDirectory: async () => undefined,
      setLaunchAtLogin: () => undefined, restart: () => undefined,
      managedConfiguration: () => ({ controlPlaneUrl: "https://voice.example.com", deviceId, deviceToken })
    };
    const created = await createApp({ ...config, dataDir, phoneMode: "managed", controlPlane: { url: undefined, deviceId: undefined, deviceToken: undefined } }, runtime);
    await new Promise<void>((resolve) => created.server.listen(0, "127.0.0.1", resolve)); const port = (created.server.address() as AddressInfo).port;
    try {
      const response = await actualFetch(`http://127.0.0.1:${port}/api/users/quick-onboard`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
          id: "owner", name: "Owner", workspaceRoot: workspace, allowedCallers: ["+13125550101"], pin: "2468",
          notifyChannel: "sms", notifyTo: "+13125550101", model: "gpt-5.6-terra", areaCode: 312,
          confirmPurchase: true, enrollmentCode: "", requestId: randomUUID()
        })
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ phoneNumber: "+13125550444", existing: true });
      expect(remoteCalls).toEqual(["https://voice.example.com/v1/device", "https://voice.example.com/v1/claim-number"]);
    } finally {
      await new Promise<void>((resolve) => created.server.close(() => resolve())); created.store.close();
    }
  });
});
