import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { DesktopUpdater, type UpdateClient } from "../src/desktop-updater.js";

class FakeUpdateClient extends EventEmitter implements UpdateClient {
  autoDownload = true;
  autoInstallOnAppQuit = false;
  allowPrerelease = true;
  allowDowngrade = true;
  logger: unknown;
  checkResult: { updateInfo: { version: string } } | null = { updateInfo: { version: "0.2.4" } };
  quitAndInstall = vi.fn();

  async checkForUpdates() {
    this.emit("checking-for-update");
    if (this.checkResult) this.emit("update-available", this.checkResult.updateInfo);
    else this.emit("update-not-available", { version: "0.2.3" });
    return this.checkResult;
  }

  async downloadUpdate() {
    this.emit("download-progress", { percent: 52.25, transferred: 52, total: 100, bytesPerSecond: 10 });
    this.emit("update-downloaded", { version: this.checkResult?.updateInfo.version || "0.2.4" });
    return [];
  }
}

describe("DesktopUpdater", () => {
  it("checks, downloads, reports progress, and installs one signed production update", async () => {
    const client = new FakeUpdateClient();
    const changes: string[] = [];
    const updater = new DesktopUpdater("0.2.3", client, true, (state) => changes.push(state.phase));

    expect(client.autoDownload).toBe(false);
    expect(client.autoInstallOnAppQuit).toBe(true);
    expect(client.allowPrerelease).toBe(false);
    expect(client.allowDowngrade).toBe(false);

    expect(await updater.checkForUpdates()).toMatchObject({ phase: "available", availableVersion: "0.2.4" });
    expect(await updater.downloadUpdate()).toMatchObject({ phase: "downloaded", percent: 100 });
    updater.installUpdate();

    expect(changes).toContain("downloading");
    expect(client.quitAndInstall).toHaveBeenCalledWith(false, true);
  });

  it("reports an up-to-date app and blocks installation before download", async () => {
    const client = new FakeUpdateClient();
    client.checkResult = null;
    const updater = new DesktopUpdater("0.2.3", client, true);

    expect(await updater.checkForUpdates()).toMatchObject({ phase: "up-to-date", availableVersion: undefined });
    expect(() => updater.installUpdate()).toThrow("Download the update before installing it.");
  });

  it("stays unavailable in development and server-only builds", async () => {
    const updater = new DesktopUpdater("0.2.3", new FakeUpdateClient(), false);
    expect(updater.state()).toMatchObject({ supported: false, phase: "unsupported" });
    await expect(updater.checkForUpdates()).rejects.toThrow("installed macOS app");
  });
});
