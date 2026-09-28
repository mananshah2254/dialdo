import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { defaultDesktopSettings, desktopEnvironment, desktopSettingsFromEnvironment, publicDesktopSettings } from "../src/desktop-config.js";
import { createApp, type DesktopRuntime } from "../src/server.js";

const created: string[] = [];
afterEach(async () => { await Promise.all(created.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

describe("macOS desktop distribution", () => {
  it("maps encrypted settings to runtime environment without exposing secrets publicly", () => {
    const settings = { ...defaultDesktopSettings, onboardingComplete: true, openaiApiKey: "secret-openai", twilioAccountSid: `AC${"a".repeat(32)}`, twilioAuthToken: "secret-twilio", cloudflareTunnelToken: "secret-tunnel", publicBaseUrl: "https://voice.example.com" };
    const environment = desktopEnvironment(settings, { dataDir: "/data", workflowsFile: "/workflows.json", chromeExecutable: "/Chrome" });
    expect(environment.OPENAI_API_KEY).toBe("secret-openai"); expect(environment.DATA_DIR).toBe("/data");
    const publicValue = publicDesktopSettings(settings, true); expect(publicValue).not.toHaveProperty("openaiApiKey"); expect(publicValue).not.toHaveProperty("cloudflareTunnelToken"); expect(publicValue.tunnelTokenConfigured).toBe(true);
  });

  it("keeps a fresh installation offline until managed enrollment completes", () => {
    const fresh = { ...defaultDesktopSettings, installationId: "12345678-1234-4234-8234-123456789012", deviceToken: "a".repeat(64) };
    const environment = desktopEnvironment(fresh, { dataDir: "/data", workflowsFile: "/workflows.json" });
    expect(environment).not.toHaveProperty("CONTROL_PLANE_URL"); expect(environment).not.toHaveProperty("DEVICE_ID"); expect(environment).not.toHaveProperty("DEVICE_TOKEN");
    expect(publicDesktopSettings(fresh, false).openaiConfigured).toBe(false);
    const active = { ...fresh, onboardingComplete: true };
    expect(desktopEnvironment(active, { dataDir: "/data", workflowsFile: "/workflows.json" })).toMatchObject({ CONTROL_PLANE_URL: "https://voice.gitpixelpush.com", DEVICE_ID: fresh.installationId, DEVICE_TOKEN: fresh.deviceToken });
    expect(publicDesktopSettings(active, false).openaiConfigured).toBe(true);
  });

  it("converts a configured legacy environment into encrypted desktop settings", () => {
    const settings = desktopSettingsFromEnvironment({
      OPENAI_API_KEY: "legacy-openai", OPENAI_MODEL: "gpt-5.6-terra", PHONE_MODE: "twilio-media",
      TWILIO_ACCOUNT_SID: `AC${"b".repeat(32)}`, TWILIO_AUTH_TOKEN: "legacy-twilio",
      PUBLIC_BASE_URL: "https://voice.example.com", DASHBOARD_TOKEN: "legacy-dashboard"
    });
    expect(settings).toMatchObject({ onboardingComplete: true, openaiApiKey: "legacy-openai", openaiModel: "gpt-5.6-terra", twilioAuthToken: "legacy-twilio", dashboardToken: "legacy-dashboard" });
  });

  it("migrates a pre-0.2.6 model selection while routing computer work to Astra", () => {
    const settings = desktopSettingsFromEnvironment({ OPENAI_MODEL: "gpt-5.4-nano" });
    expect(settings.openaiModel).toBe("gpt-5.6-terra");
    expect(settings.openaiComputerModel).toBe("gpt-6-astra");
    expect(settings.openaiRecoveryModel).toBe("gpt-6-astra");
  });

  it("provides loopback-only guided settings and folder chooser endpoints", async () => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), "dialdo-desktop-")); created.push(dataDir); let saved: Record<string, unknown> | undefined; let launchAtLogin = false; let requestedPermission: string | undefined; let updateChecks = 0; let updateDownloads = 0; let updateInstalls = 0;
    const update = { supported: true, phase: "available", currentVersion: "0.2.3", availableVersion: "0.2.4", message: "Update available." };
    const runtime: DesktopRuntime = {
      state: () => ({ isDesktopApp: true, onboardingComplete: false }),
      updateState: () => update,
      checkForUpdates: async () => { updateChecks += 1; return update; },
      downloadUpdate: async () => { updateDownloads += 1; return { ...update, phase: "downloaded" }; },
      installUpdate: () => { updateInstalls += 1; },
      permissionState: async () => ({ accessibility: false, automation: null, appManagement: null, screenRecording: false }),
      requestPermission: async (pane) => { requestedPermission = pane; return { screenRecording: pane === "screenRecording", openedSettings: false }; },
      saveSettings: async (input) => { saved = input; }, chooseDirectory: async () => "/Users/Test", setLaunchAtLogin: (enabled) => { launchAtLogin = enabled; }, restart: () => undefined
    };
    const createdApp = await createApp({ ...config, dataDir, openai: { ...config.openai, apiKey: undefined } }, runtime);
    await new Promise<void>((resolve) => createdApp.server.listen(0, "127.0.0.1", resolve)); const port = (createdApp.server.address() as AddressInfo).port;
    try {
      const state = await fetch(`http://127.0.0.1:${port}/api/state`).then((response) => response.json()) as { desktop: { isDesktopApp: boolean } }; expect(state.desktop.isDesktopApp).toBe(true);
      const folder = await fetch(`http://127.0.0.1:${port}/api/desktop/choose-directory`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((response) => response.json()) as { path: string }; expect(folder.path).toBe("/Users/Test");
      const permissions = await fetch(`http://127.0.0.1:${port}/api/permissions`).then((response) => response.json()) as { accessibility: boolean; screenRecording: boolean }; expect(permissions).toMatchObject({ accessibility: false, screenRecording: false });
      const requested = await fetch(`http://127.0.0.1:${port}/api/permissions/open`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pane: "screenRecording" }) }).then((response) => response.json()) as { screenRecording: boolean }; expect(requested.screenRecording).toBe(true); expect(requestedPermission).toBe("screenRecording");
      const updateState = await fetch(`http://127.0.0.1:${port}/api/desktop/update`).then((response) => response.json()) as { update: Record<string, unknown> }; expect(updateState.update).toMatchObject({ phase: "available", availableVersion: "0.2.4" });
      await fetch(`http://127.0.0.1:${port}/api/desktop/update/check`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); expect(updateChecks).toBe(1);
      await fetch(`http://127.0.0.1:${port}/api/desktop/update/download`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }); expect(updateDownloads).toBe(1);
      await fetch(`http://127.0.0.1:${port}/api/desktop/update/install`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      await new Promise((resolve) => setTimeout(resolve, 250)); expect(updateInstalls).toBe(1);
      const response = await fetch(`http://127.0.0.1:${port}/api/desktop/settings`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ onboardingComplete: true, openaiApiKey: "sk-test", openaiModel: "gpt-5.6-terra", twilioAccountSid: "", twilioAuthToken: "", publicBaseUrl: "", cloudflareTunnelToken: "", phoneMode: "browser", speechProvider: "openai", googleClientId: "", googleClientSecret: "", launchAtLogin: true }) });
      expect(response.ok).toBe(true); expect(saved).toMatchObject({ onboardingComplete: true, phoneMode: "browser" }); expect(launchAtLogin).toBe(true);
    } finally { await new Promise<void>((resolve) => createdApp.server.close(() => resolve())); createdApp.store.close(); }
  });
});
