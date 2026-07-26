import updaterPackage from "electron-updater";

export type UpdatePhase =
  | "unsupported"
  | "idle"
  | "checking"
  | "up-to-date"
  | "available"
  | "downloading"
  | "downloaded"
  | "error";

export type DesktopUpdateState = {
  supported: boolean;
  phase: UpdatePhase;
  currentVersion: string;
  availableVersion?: string;
  percent?: number;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  checkedAt?: string;
  message: string;
};

type UpdateInfoLike = {
  version: string;
};

type ProgressInfoLike = {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
};

type UpdateCheckResultLike = {
  updateInfo: UpdateInfoLike;
} | null;

export type UpdateClient = {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  allowPrerelease: boolean;
  allowDowngrade: boolean;
  logger: unknown;
  on(event: "checking-for-update", listener: () => void): unknown;
  on(event: "update-available", listener: (info: UpdateInfoLike) => void): unknown;
  on(event: "update-not-available", listener: (info: UpdateInfoLike) => void): unknown;
  on(event: "download-progress", listener: (progress: ProgressInfoLike) => void): unknown;
  on(event: "update-downloaded", listener: (info: UpdateInfoLike) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  checkForUpdates(): Promise<UpdateCheckResultLike>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
};

type Timer = ReturnType<typeof setTimeout>;

function publicUpdateError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/404|latest-mac\.yml|no published versions/i.test(message)) return "No production update is published yet.";
  if (/signature|code sign|could not get code signature/i.test(message)) return "The update failed its security verification and was not installed.";
  if (/ENOTFOUND|ECONN|ETIMEDOUT|network|internet|offline/i.test(message)) return "DialDo could not reach the update service. Check your internet connection and try again.";
  return "DialDo could not complete the update. Try again in a moment.";
}

export function createElectronUpdateClient(): UpdateClient {
  return updaterPackage.autoUpdater as unknown as UpdateClient;
}

export class DesktopUpdater {
  private current: DesktopUpdateState;
  private checkPromise?: Promise<DesktopUpdateState>;
  private downloadPromise?: Promise<DesktopUpdateState>;
  private initialCheck?: Timer;
  private recurringCheck?: Timer;

  constructor(
    currentVersion: string,
    private readonly client: UpdateClient,
    supported: boolean,
    private readonly onChange: (state: DesktopUpdateState) => void = () => undefined
  ) {
    this.current = supported
      ? {
          supported: true,
          phase: "idle",
          currentVersion,
          message: "Updates are verified, downloaded, and installed securely from DialDo."
        }
      : {
          supported: false,
          phase: "unsupported",
          currentVersion,
          message: "Automatic updates are available in the installed macOS app."
        };
    if (!supported) return;

    client.autoDownload = false;
    client.autoInstallOnAppQuit = true;
    client.allowPrerelease = false;
    client.allowDowngrade = false;
    client.logger = {
      info: (...values: unknown[]) => console.info("[DialDo updater]", ...values),
      warn: (...values: unknown[]) => console.warn("[DialDo updater]", ...values),
      error: (...values: unknown[]) => console.error("[DialDo updater]", ...values),
      debug: (...values: unknown[]) => console.debug("[DialDo updater]", ...values)
    };
    this.bindEvents();
  }

  state() {
    return { ...this.current };
  }

  start() {
    if (!this.current.supported || this.initialCheck || this.recurringCheck) return;
    this.initialCheck = setTimeout(() => {
      this.initialCheck = undefined;
      void this.checkForUpdates(false);
    }, 45_000);
    this.recurringCheck = setInterval(() => {
      if (!["checking", "downloading", "downloaded"].includes(this.current.phase)) void this.checkForUpdates(false);
    }, 6 * 60 * 60_000);
    this.initialCheck.unref?.();
    this.recurringCheck.unref?.();
  }

  stop() {
    if (this.initialCheck) clearTimeout(this.initialCheck);
    if (this.recurringCheck) clearInterval(this.recurringCheck);
    this.initialCheck = undefined;
    this.recurringCheck = undefined;
  }

  async checkForUpdates(manual = true) {
    this.assertSupported();
    if (this.current.phase === "downloaded" || this.current.phase === "downloading") return this.state();
    if (this.checkPromise) return this.checkPromise;
    this.setState({
      phase: "checking",
      percent: undefined,
      transferred: undefined,
      total: undefined,
      bytesPerSecond: undefined,
      message: manual ? "Checking for a newer signed version…" : "Checking quietly for updates…"
    });
    this.checkPromise = (async () => {
      try {
        const result = await this.client.checkForUpdates();
        if (this.current.phase === "checking") {
          const availableVersion = result?.updateInfo?.version;
          this.setState(availableVersion && availableVersion !== this.current.currentVersion
            ? { phase: "available", availableVersion, checkedAt: new Date().toISOString(), message: `DialDo ${availableVersion} is ready to download.` }
            : { phase: "up-to-date", availableVersion: undefined, checkedAt: new Date().toISOString(), message: "You have the newest production version." });
        }
        return this.state();
      } catch (error) {
        console.error("DialDo update check failed", error);
        this.setState({ phase: "error", checkedAt: new Date().toISOString(), message: publicUpdateError(error) });
        return this.state();
      } finally {
        this.checkPromise = undefined;
      }
    })();
    return this.checkPromise;
  }

  async downloadUpdate() {
    this.assertSupported();
    if (this.current.phase === "downloaded") return this.state();
    if (this.current.phase !== "available" && this.current.phase !== "error") {
      throw Object.assign(new Error("Check for an update before downloading."), { statusCode: 409 });
    }
    if (this.downloadPromise) return this.downloadPromise;
    this.setState({ phase: "downloading", percent: 0, transferred: 0, total: undefined, bytesPerSecond: undefined, message: "Downloading the signed update…" });
    this.downloadPromise = (async () => {
      try {
        await this.client.downloadUpdate();
        return this.state();
      } catch (error) {
        console.error("DialDo update download failed", error);
        this.setState({ phase: "error", message: publicUpdateError(error) });
        return this.state();
      } finally {
        this.downloadPromise = undefined;
      }
    })();
    return this.downloadPromise;
  }

  installUpdate() {
    this.assertSupported();
    if (this.current.phase !== "downloaded") throw Object.assign(new Error("Download the update before installing it."), { statusCode: 409 });
    this.client.quitAndInstall(false, true);
  }

  private assertSupported() {
    if (!this.current.supported) throw Object.assign(new Error("Automatic updates are available only in the installed macOS app."), { statusCode: 409 });
  }

  private bindEvents() {
    this.client.on("checking-for-update", () => {
      if (this.current.phase !== "checking") this.setState({ phase: "checking", message: "Checking for a newer signed version…" });
    });
    this.client.on("update-available", (info) => {
      this.setState({
        phase: "available",
        availableVersion: info.version,
        checkedAt: new Date().toISOString(),
        message: `DialDo ${info.version} is ready to download.`
      });
    });
    this.client.on("update-not-available", () => {
      this.setState({
        phase: "up-to-date",
        availableVersion: undefined,
        checkedAt: new Date().toISOString(),
        message: "You have the newest production version."
      });
    });
    this.client.on("download-progress", (progress) => {
      const percent = Math.max(0, Math.min(100, Number(progress.percent.toFixed(1))));
      this.setState({
        phase: "downloading",
        percent,
        transferred: progress.transferred,
        total: progress.total,
        bytesPerSecond: progress.bytesPerSecond,
        message: `Downloading DialDo ${this.current.availableVersion ?? ""}…`.replace(/\s+…$/, "…")
      });
    });
    this.client.on("update-downloaded", (info) => {
      this.setState({
        phase: "downloaded",
        availableVersion: info.version,
        percent: 100,
        message: `DialDo ${info.version} is ready. Restart once to finish the update.`
      });
    });
    this.client.on("error", (error) => {
      console.error("DialDo updater error", error);
      this.setState({ phase: "error", message: publicUpdateError(error) });
    });
  }

  private setState(patch: Partial<DesktopUpdateState>) {
    this.current = { ...this.current, ...patch };
    this.onChange(this.state());
  }
}
