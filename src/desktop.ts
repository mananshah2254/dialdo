import { randomBytes, randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { access, copyFile, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { app, BrowserWindow, Menu, Tray, desktopCapturer, dialog, nativeImage, nativeTheme, safeStorage, shell, systemPreferences } from "electron";
import { parse as parseEnvironment } from "dotenv";
import { defaultDesktopSettings, desktopEnvironment, desktopSettingsFromEnvironment, publicDesktopSettings, type DesktopSettings } from "./desktop-config.js";
import { COMPUTER_MODEL, DEFAULT_USER_MODEL, isUserModel, RECOVERY_MODEL } from "./models.js";
import { createElectronUpdateClient, DesktopUpdater } from "./desktop-updater.js";
import type { DesktopRuntime } from "./server.js";

app.setName("DialDo");
app.setPath("userData", process.env.DIALDO_USER_DATA_DIR || process.env.CALLPILOT_USER_DATA_DIR || path.join(app.getPath("appData"), "DialDo"));

const execFileAsync = promisify(execFile);
const legacyLaunchAgent = "com.callpilot.agent";

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let server: import("node:http").Server | undefined;
let settings: DesktopSettings = { ...defaultDesktopSettings };
let restarting = false;
let quitting = false;
let tunnel: ChildProcess | undefined;
let tunnelRunning = false;
let tunnelRetry: NodeJS.Timeout | undefined;
let legacyStoppedByApp = false;
let managedRelay: { start(): void; stop(): void; connected: boolean } | undefined;
let automationPermission: boolean | null = null;
let desktopUpdater: DesktopUpdater | undefined;

const permissionUrls: Record<string, string> = {
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
  fullDisk: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  automation: "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation",
  appManagement: "x-apple.systempreferences:com.apple.preference.security?Privacy_AppBundles",
  screenRecording: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
};

function macPermissionState() {
  return {
    accessibility: process.platform === "darwin" ? systemPreferences.isTrustedAccessibilityClient(false) : true,
    automation: automationPermission,
    // App Management protects modifying installed app bundles. DialDo's normal app
    // control uses Accessibility and Automation, so it should not request this eagerly.
    appManagement: null,
    screenRecording: process.platform === "darwin" ? systemPreferences.getMediaAccessStatus("screen") === "granted" : true
  };
}

async function openPermissionSettings(pane: string) {
  const url = permissionUrls[pane];
  if (!url) throw new Error("Unknown permission pane.");
  await shell.openExternal(url);
}

async function requestMacPermission(pane: string) {
  if (process.platform !== "darwin") return { ...macPermissionState(), openedSettings: false };
  if (pane === "accessibility") {
    const granted = systemPreferences.isTrustedAccessibilityClient(true);
    if (!granted) await openPermissionSettings(pane);
    return { ...macPermissionState(), openedSettings: !granted };
  }
  if (pane === "screenRecording") {
    if (systemPreferences.getMediaAccessStatus("screen") !== "granted") {
      // Enumerating with a non-empty thumbnail performs an actual screen access.
      // Merely opening System Settings does not register DialDo with TCC.
      await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 }, fetchWindowIcons: false });
    }
    const granted = systemPreferences.getMediaAccessStatus("screen") === "granted";
    if (!granted) await openPermissionSettings(pane);
    return { ...macPermissionState(), openedSettings: !granted, restartRequired: granted };
  }
  if (pane === "automation") {
    try {
      await execFileAsync("/usr/bin/osascript", ["-e", "tell application \"Finder\" to get name"], { timeout: 15_000 });
      automationPermission = true;
    } catch (error) {
      automationPermission = false;
      console.warn("DialDo Automation permission was not granted", error);
    }
    if (!automationPermission) await openPermissionSettings(pane);
    return { ...macPermissionState(), openedSettings: !automationPermission };
  }
  // Full Disk Access is user-selected. App Management is requested by macOS only
  // when an app actually attempts to update or delete another installed app.
  await openPermissionSettings(pane);
  return { ...macPermissionState(), openedSettings: true };
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) { console.error("Another DialDo desktop instance already owns the application lock."); app.quit(); }
app.on("second-instance", () => showWindow());

function settingsFile() { return path.join(app.getPath("userData"), "settings.enc"); }

async function loadSettings() {
  try {
    const encrypted = await readFile(settingsFile());
    if (!safeStorage.isEncryptionAvailable()) throw new Error("macOS secure storage is unavailable.");
    const loaded = { ...defaultDesktopSettings, ...JSON.parse(safeStorage.decryptString(encrypted)) } as DesktopSettings;
    if (!isUserModel(loaded.openaiModel)) loaded.openaiModel = DEFAULT_USER_MODEL;
    loaded.openaiComputerModel = COMPUTER_MODEL;
    loaded.openaiRecoveryModel = RECOVERY_MODEL;
    loaded.installationId ||= randomUUID(); loaded.deviceToken ||= randomBytes(32).toString("hex");
    return loaded;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {
      ...defaultDesktopSettings, installationId: randomUUID(), deviceToken: randomBytes(32).toString("hex"), dashboardToken: randomBytes(32).toString("hex")
    };
    console.error("DialDo desktop startup failed", error);
    throw error;
  }
}

async function saveSettings(input: Record<string, unknown>) {
  const next: DesktopSettings = { ...settings };
  const secretKeys = new Set(["deviceToken", "openaiApiKey", "twilioAccountSid", "twilioAuthToken", "twilioWebhookAuthToken", "cloudflareTunnelToken", "googleClientId", "googleClientSecret", "dashboardToken"]);
  const keys: Array<keyof DesktopSettings> = ["onboardingComplete", "installationId", "deviceToken", "controlPlaneUrl", "openaiApiKey", "openaiModel", "twilioAccountSid", "twilioAuthToken", "twilioWebhookAuthToken", "publicBaseUrl", "cloudflareTunnelToken", "phoneMode", "speechProvider", "googleClientId", "googleClientSecret"];
  for (const key of keys) {
    if (!(key in input)) continue;
    const value = input[key];
    if (typeof value === "string" && !value.trim()) {
      if (!secretKeys.has(key)) delete next[key];
      continue;
    }
    Object.assign(next, { [key]: value });
  }
  next.dashboardToken ||= randomBytes(32).toString("hex");
  if (!safeStorage.isEncryptionAvailable()) throw new Error("macOS secure storage is unavailable. Unlock the login Keychain and try again.");
  await mkdir(path.dirname(settingsFile()), { recursive: true, mode: 0o700 });
  await writeFile(settingsFile(), safeStorage.encryptString(JSON.stringify(next)), { mode: 0o600 });
  settings = next;
}

async function existingChrome() {
  const candidates = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"
  ];
  for (const candidate of candidates) { try { await access(candidate); return candidate; } catch { /* try the next browser */ } }
  return undefined;
}

async function migrateRenamedProductData() {
  if (process.platform !== "darwin" || process.env.DIALDO_USER_DATA_DIR || process.env.CALLPILOT_USER_DATA_DIR) return;
  const current = app.getPath("userData");
  const legacy = path.join(app.getPath("appData"), "CallPilot");
  if (current === legacy) return;
  try { await access(path.join(current, "settings.enc")); return; } catch { /* no DialDo identity yet */ }
  try { await access(path.join(legacy, "settings.enc")); } catch { return; }

  // Electron safeStorage derives its encryption key from this Keychain secret.
  // Copying it under the renamed service preserves the encrypted device token,
  // assigned number, and settings without ever writing the secret to disk or logs.
  const { stdout: legacySafeStorageSecret } = await execFileAsync("/usr/bin/security", [
    "find-generic-password", "-a", "CallPilot Key", "-s", "CallPilot Safe Storage", "-w"
  ]);
  await execFileAsync("/usr/bin/security", [
    "add-generic-password", "-U", "-a", "DialDo Key", "-s", "DialDo Safe Storage", "-w", legacySafeStorageSecret.trim()
  ]);
  await mkdir(current, { recursive: true, mode: 0o700 });
  await cp(legacy, current, { recursive: true, force: false, errorOnExist: false });
  console.info("Migrated the existing installation to DialDo without changing its device identity.");
}

function legacyPlist() { return path.join(app.getPath("home"), "Library", "LaunchAgents", `${legacyLaunchAgent}.plist`); }

async function legacyInstallationRoot() {
  if (process.platform !== "darwin") return undefined;
  try {
    const { stdout } = await execFileAsync("/usr/bin/plutil", ["-extract", "WorkingDirectory", "raw", "-o", "-", legacyPlist()]);
    const root = stdout.trim();
    await access(path.join(root, ".env"));
    return root;
  } catch {
    return undefined;
  }
}

async function migrateLegacyInstallation(dataDir: string, workflowsFile: string) {
  if (Number(process.env.PORT || 8787) !== 8787) return;
  try { await access(settingsFile()); return; } catch { /* first Mac app launch */ }
  const root = await legacyInstallationRoot(); if (!root) return;
  const legacyData = path.join(root, "agentic-calls-data");
  try {
    await access(path.join(legacyData, "callpilot.sqlite"));
    await stopLegacyServer();
    await cp(legacyData, dataDir, { recursive: true, force: false, errorOnExist: false });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try { await copyFile(path.join(root, "workflows.json"), workflowsFile); } catch { /* use the bundled workflows below */ }
  const migrated = desktopSettingsFromEnvironment(parseEnvironment(await readFile(path.join(root, ".env"))), { ...defaultDesktopSettings, dashboardToken: randomBytes(32).toString("hex") });
  settings = migrated;
  await saveSettings(migrated as unknown as Record<string, unknown>);
  console.info("Migrated the previous command-line installation into DialDo secure storage.");
}

async function prepareAppEnvironment() {
  await migrateRenamedProductData();
  const userData = app.getPath("userData"); const dataDir = path.join(userData, "data"); const workflowsFile = path.join(userData, "workflows.json");
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await migrateLegacyInstallation(dataDir, workflowsFile);
  try { await access(workflowsFile); }
  catch {
    const bundled = app.isPackaged ? path.join(process.resourcesPath, "workflows.json") : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "workflows.json");
    await copyFile(bundled, workflowsFile);
  }
  settings = await loadSettings();
  Object.assign(process.env, desktopEnvironment(settings, { dataDir, workflowsFile, chromeExecutable: await existingChrome() }));
}

async function stopLegacyServer() {
  if (process.platform !== "darwin") return false;
  const service = `gui/${process.getuid?.() ?? 0}/${legacyLaunchAgent}`;
  try {
    await execFileAsync("/bin/launchctl", ["print", service]);
  } catch {
    return false;
  }
  await execFileAsync("/bin/launchctl", ["bootout", service]);
  legacyStoppedByApp = true;
  console.info(`Stopped the previous background service ${legacyLaunchAgent}.`);
  return true;
}

async function restartLegacyServer() {
  if (!legacyStoppedByApp || process.platform !== "darwin") return;
  try {
    await execFileAsync("/bin/launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 0}`, legacyPlist()]);
    legacyStoppedByApp = false;
    console.info(`Restored the previous background service ${legacyLaunchAgent} after startup failed.`);
  } catch (error) {
    console.error("Could not restore the previous background service", error);
  }
}

async function listenWithLegacyTakeover(port: number) {
  const listenOnce = () => new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server!.once("error", onError);
    server!.listen(port, "127.0.0.1", () => { server!.off("error", onError); resolve(); });
  });
  try {
    await listenOnce();
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || port !== 8787 || !await stopLegacyServer()) throw error;
  }
  for (let attempt = 0; attempt < 15; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    try { await listenOnce(); return; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE" || attempt === 14) throw error;
    }
  }
}

async function cloudflaredExecutable() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "cloudflared", process.arch, "cloudflared")]
    : [path.join(app.getAppPath(), "vendor", "cloudflared", process.arch, "cloudflared"), "/opt/homebrew/bin/cloudflared", "/usr/local/bin/cloudflared"];
  for (const candidate of candidates) { try { await access(candidate); return candidate; } catch { /* try another bundled or installed binary */ } }
  return undefined;
}

async function startTunnel() {
  if (settings.phoneMode === "managed" || !settings.cloudflareTunnelToken || quitting || tunnel) return;
  const executable = await cloudflaredExecutable(); if (!executable) return;
  const logs = path.join(app.getPath("userData"), "logs"); await mkdir(logs, { recursive: true, mode: 0o700 });
  const output = createWriteStream(path.join(logs, "cloudflared.log"), { flags: "a", mode: 0o600 });
  tunnel = spawn(executable, ["tunnel", "--no-autoupdate", "run"], {
    env: { ...process.env, TUNNEL_TOKEN: settings.cloudflareTunnelToken }, stdio: ["ignore", "pipe", "pipe"]
  });
  tunnel.stdout?.pipe(output, { end: false }); tunnel.stderr?.pipe(output, { end: false });
  tunnel.once("spawn", () => { tunnelRunning = true; });
  tunnel.once("error", (error) => { output.write(`\nDialDo tunnel error: ${error.message}\n`); });
  tunnel.once("exit", (code) => {
    tunnelRunning = false; tunnel = undefined; output.write(`\nTunnel exited ${code ?? "without a code"}.\n`); output.end();
    if (!quitting) tunnelRetry = setTimeout(() => { void startTunnel(); }, 5_000);
  });
}

function showWindow() {
  if (!window) return;
  if (!window.isVisible()) window.show(); window.focus(); app.dock?.show();
}

function createWindow(port: number) {
  nativeTheme.themeSource = "dark";
  window = new BrowserWindow({
    width: 1280, height: 840, minWidth: 760, minHeight: 560, show: false,
    title: "DialDo", titleBarStyle: "hiddenInset", trafficLightPosition: { x: 18, y: 17 }, backgroundColor: "#090c11",
    movable: true, resizable: true, minimizable: true, maximizable: true, fullscreenable: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true }
  });
  window.webContents.setWindowOpenHandler(({ url }) => { void shell.openExternal(url); return { action: "deny" }; });
  window.on("close", (event) => { if (!quitting) { event.preventDefault(); window?.hide(); } });
  window.on("closed", () => { window = null; });
  window.on("hide", () => app.dock?.hide());
  void window.loadURL(`http://127.0.0.1:${port}`).then(() => {
    const openedAtLogin = app.getLoginItemSettings().wasOpenedAtLogin || process.argv.includes("--hidden");
    if (!openedAtLogin || !settings.onboardingComplete) showWindow(); else app.dock?.hide();
  });
}

function createTray() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, "assets", "trayTemplate.png"), path.join(process.resourcesPath, "assets", "appIcon.png")]
    : [path.join(app.getAppPath(), "build", "trayTemplate.png"), path.join(app.getAppPath(), "build", "icon.png")];
  let source = nativeImage.createEmpty();
  for (const candidate of candidates) {
    source = nativeImage.createFromPath(candidate);
    if (!source.isEmpty()) break;
  }
  if (source.isEmpty()) throw new Error("The DialDo menu-bar icon could not be loaded.");
  const icon = source.resize({ width: 18, height: 18, quality: "best" }); icon.setTemplateImage(true); tray = new Tray(icon);
  const refreshMenu = () => tray?.setContextMenu(Menu.buildFromTemplate([
    { label: "Open DialDo", click: showWindow },
    { label: "Open Setup", click: () => { showWindow(); void window?.webContents.executeJavaScript("document.querySelector('[data-view=setup]')?.click()", true); } },
    { type: "separator" },
    {
      label: "Check for Updates…",
      enabled: Boolean(desktopUpdater?.state().supported),
      click: () => {
        showWindow();
        void window?.webContents.executeJavaScript("document.querySelector('[data-view=setup]')?.click()", true);
        void desktopUpdater?.checkForUpdates(true);
      }
    },
    { type: "separator" },
    { label: "Launch at Login", type: "checkbox", checked: app.getLoginItemSettings().openAtLogin, click: (item) => { app.setLoginItemSettings({ openAtLogin: item.checked, openAsHidden: true, args: ["--hidden"] }); refreshMenu(); } },
    { type: "separator" },
    { label: "Quit DialDo", click: () => { quitting = true; app.quit(); } }
  ]));
  tray.setToolTip("DialDo — say it, done"); tray.on("click", showWindow); refreshMenu();
}

app.whenReady().then(async () => {
  try {
    const appIconPath = app.isPackaged ? path.join(process.resourcesPath, "assets", "appIcon.png") : path.join(app.getAppPath(), "build", "icon.png");
    const appIcon = nativeImage.createFromPath(appIconPath);
    if (!appIcon.isEmpty()) app.dock?.setIcon(appIcon);
    await prepareAppEnvironment();
    const [{ config }, { createApp }] = await Promise.all([import("./config.js"), import("./server.js")]);
    const home = app.getPath("home");
    const accountName = path.basename(home).replace(/[._-]+/g, " ").trim();
    const defaultOwnerName = accountName ? accountName.replace(/\b\w/g, (letter) => letter.toUpperCase()) : "Mac Owner";
    desktopUpdater = new DesktopUpdater(
      app.getVersion(),
      createElectronUpdateClient(),
      app.isPackaged && process.platform === "darwin"
    );
    const runtime: DesktopRuntime = {
      state: () => ({
        ...publicDesktopSettings(settings, app.getLoginItemSettings().openAtLogin),
        appVersion: app.getVersion(),
        tunnelRunning,
        defaultOwnerName,
        defaultWorkspace: home
      }),
      updateState: () => desktopUpdater!.state(),
      checkForUpdates: (manual) => desktopUpdater!.checkForUpdates(manual),
      downloadUpdate: () => desktopUpdater!.downloadUpdate(),
      installUpdate: () => desktopUpdater!.installUpdate(),
      permissionState: async () => macPermissionState(),
      requestPermission: requestMacPermission,
      saveSettings,
      chooseDirectory: async () => {
        const options: Electron.OpenDialogOptions = { properties: ["openDirectory", "createDirectory"], title: "Choose the files DialDo may access" };
        return (await (window ? dialog.showOpenDialog(window, options) : dialog.showOpenDialog(options))).filePaths[0];
      },
      setLaunchAtLogin: (enabled) => app.setLoginItemSettings({ openAtLogin: enabled, openAsHidden: true, args: ["--hidden"] }),
      restart: () => { restarting = true; quitting = true; app.relaunch(); app.exit(0); },
      twilioConfiguration: () => ({ accountSid: settings.twilioAccountSid, authToken: settings.twilioAuthToken, publicBaseUrl: settings.publicBaseUrl }),
      managedConfiguration: () => ({ controlPlaneUrl: settings.controlPlaneUrl, deviceId: settings.installationId, deviceToken: settings.deviceToken })
    };
    const created = await createApp(config, runtime); server = created.server; managedRelay = created.relay;
    await listenWithLegacyTakeover(config.port);
    managedRelay?.start(); createWindow(config.port); createTray(); desktopUpdater.start(); void startTunnel();
  } catch (error) {
    await restartLegacyServer();
    dialog.showErrorBox("DialDo could not start", `${(error as Error).message}\n\nIf port 8787 is already in use, stop the previous DialDo background service before opening the Mac app.`);
    app.quit();
  }
});

app.on("activate", showWindow);
app.on("window-all-closed", () => { if (process.platform !== "darwin") app.quit(); });
app.on("before-quit", () => { quitting = true; if (tunnelRetry) clearTimeout(tunnelRetry); desktopUpdater?.stop(); managedRelay?.stop(); tunnel?.kill("SIGTERM"); server?.close(); });
