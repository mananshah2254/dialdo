import { COMPUTER_MODEL, DEFAULT_USER_MODEL, isUserModel, RECOVERY_MODEL, type UserModel } from "./models.js";

export type DesktopSettings = {
  onboardingComplete: boolean;
  installationId?: string;
  deviceToken?: string;
  controlPlaneUrl?: string;
  openaiApiKey?: string;
  openaiModel: UserModel;
  openaiComputerModel: typeof COMPUTER_MODEL;
  openaiRecoveryModel: typeof RECOVERY_MODEL;
  twilioAccountSid?: string;
  twilioAuthToken?: string;
  twilioWebhookAuthToken?: string;
  publicBaseUrl?: string;
  cloudflareTunnelToken?: string;
  phoneMode: "managed" | "twilio-media" | "twilio-relay" | "browser";
  speechProvider: "openai" | "local";
  googleClientId?: string;
  googleClientSecret?: string;
  dashboardToken?: string;
};

export const defaultDesktopSettings: DesktopSettings = {
  onboardingComplete: false,
  controlPlaneUrl: "https://voice.gitpixelpush.com",
  openaiModel: DEFAULT_USER_MODEL,
  openaiComputerModel: COMPUTER_MODEL,
  openaiRecoveryModel: RECOVERY_MODEL,
  phoneMode: "managed",
  speechProvider: "openai"
};

export function desktopSettingsFromEnvironment(environment: NodeJS.ProcessEnv, initial: DesktopSettings = defaultDesktopSettings): DesktopSettings {
  const model = isUserModel(environment.OPENAI_MODEL ?? "") ? environment.OPENAI_MODEL as UserModel : initial.openaiModel;
  const phoneMode = ["managed", "twilio-media", "twilio-relay", "browser"].includes(environment.PHONE_MODE ?? "")
    ? environment.PHONE_MODE as DesktopSettings["phoneMode"] : initial.phoneMode;
  const speechProvider = ["openai", "local"].includes(environment.SPEECH_PROVIDER ?? "")
    ? environment.SPEECH_PROVIDER as DesktopSettings["speechProvider"] : initial.speechProvider;
  const complete = phoneMode === "managed"
    ? Boolean(environment.CONTROL_PLANE_URL && environment.DEVICE_ID && environment.DEVICE_TOKEN)
    : Boolean(environment.OPENAI_API_KEY) && (phoneMode === "browser" || Boolean(environment.TWILIO_ACCOUNT_SID && environment.TWILIO_AUTH_TOKEN && environment.PUBLIC_BASE_URL));
  return {
    ...initial,
    onboardingComplete: complete,
    installationId: environment.DEVICE_ID || initial.installationId,
    deviceToken: environment.DEVICE_TOKEN || initial.deviceToken,
    controlPlaneUrl: environment.CONTROL_PLANE_URL || initial.controlPlaneUrl,
    openaiApiKey: environment.OPENAI_API_KEY || initial.openaiApiKey,
    openaiModel: model,
    twilioAccountSid: environment.TWILIO_ACCOUNT_SID || initial.twilioAccountSid,
    twilioAuthToken: environment.TWILIO_AUTH_TOKEN || initial.twilioAuthToken,
    twilioWebhookAuthToken: environment.TWILIO_WEBHOOK_AUTH_TOKEN || initial.twilioWebhookAuthToken,
    publicBaseUrl: environment.PUBLIC_BASE_URL || initial.publicBaseUrl,
    cloudflareTunnelToken: environment.CLOUDFLARE_TUNNEL_TOKEN || initial.cloudflareTunnelToken,
    phoneMode,
    speechProvider,
    googleClientId: environment.GOOGLE_CLIENT_ID || initial.googleClientId,
    googleClientSecret: environment.GOOGLE_CLIENT_SECRET || initial.googleClientSecret,
    dashboardToken: environment.DASHBOARD_TOKEN || initial.dashboardToken
  };
}

export function desktopEnvironment(settings: DesktopSettings, paths: { dataDir: string; workflowsFile: string; chromeExecutable?: string }) {
  const values: Record<string, string | undefined> = {
    NODE_ENV: "production",
    DATA_DIR: paths.dataDir,
    WORKFLOWS_FILE: paths.workflowsFile,
    OPENAI_API_KEY: settings.openaiApiKey,
    OPENAI_MODEL: settings.openaiModel,
    OPENAI_COMPUTER_MODEL: settings.openaiComputerModel,
    OPENAI_RECOVERY_MODEL: settings.openaiRecoveryModel,
    TWILIO_ACCOUNT_SID: settings.twilioAccountSid,
    TWILIO_AUTH_TOKEN: settings.twilioAuthToken,
    TWILIO_WEBHOOK_AUTH_TOKEN: settings.twilioWebhookAuthToken || settings.twilioAuthToken,
    PUBLIC_BASE_URL: settings.publicBaseUrl,
    PHONE_MODE: settings.phoneMode,
    CONTROL_PLANE_URL: settings.onboardingComplete ? settings.controlPlaneUrl : undefined,
    DEVICE_ID: settings.onboardingComplete ? settings.installationId : undefined,
    DEVICE_TOKEN: settings.onboardingComplete ? settings.deviceToken : undefined,
    SPEECH_PROVIDER: settings.speechProvider,
    GOOGLE_CLIENT_ID: settings.googleClientId,
    GOOGLE_CLIENT_SECRET: settings.googleClientSecret,
    DASHBOARD_TOKEN: settings.dashboardToken,
    CHROME_EXECUTABLE: paths.chromeExecutable
  };
  return Object.fromEntries(Object.entries(values).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0));
}

export function publicDesktopSettings(settings: DesktopSettings, launchAtLogin: boolean) {
  return {
    isDesktopApp: true,
    onboardingComplete: settings.onboardingComplete,
    launchAtLogin,
    openaiConfigured: Boolean(settings.openaiApiKey || (settings.onboardingComplete && settings.controlPlaneUrl && settings.installationId && settings.deviceToken)),
    twilioConfigured: Boolean(settings.twilioAccountSid && settings.twilioAuthToken),
    tunnelConfigured: Boolean(settings.publicBaseUrl),
    googleConfigured: Boolean(settings.googleClientId && settings.googleClientSecret),
    tunnelTokenConfigured: Boolean(settings.cloudflareTunnelToken),
    managedConfigured: Boolean(settings.onboardingComplete && settings.controlPlaneUrl && settings.installationId && settings.deviceToken),
    controlPlaneUrl: settings.controlPlaneUrl,
    openaiModel: settings.openaiModel,
    phoneMode: settings.phoneMode,
    speechProvider: settings.speechProvider,
    publicBaseUrl: settings.publicBaseUrl
  };
}
