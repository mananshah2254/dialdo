import "dotenv/config";
import path from "node:path";
import { z } from "zod";
import { COMPUTER_MODEL, DEFAULT_USER_MODEL, RECOVERY_MODEL } from "./models.js";

const optionalUrl = z.preprocess((value) => value === "" ? undefined : value, z.string().url().optional());

const schema = z.object({
  PORT: z.coerce.number().default(8787),
  PUBLIC_BASE_URL: optionalUrl,
  DATA_DIR: z.string().default("./dialdo-data"),
  WORKSPACE_ROOT: z.string().default(process.cwd()),
  WORKFLOWS_FILE: z.string().default("./workflows.json"),
  LOG_LEVEL: z.string().default("info"),
  DASHBOARD_TOKEN: z.string().optional(),
  ALLOWED_CALLERS: z.string().default(""),
  PAIRING_PIN: z.string().min(4).optional(),
  REQUIRE_PIN: z.string().default("true"),
  TWILIO_ACCOUNT_SID: z.string().optional(),
  TWILIO_AUTH_TOKEN: z.string().optional(),
  TWILIO_WEBHOOK_AUTH_TOKEN: z.string().optional(),
  TWILIO_PHONE_NUMBER: z.string().optional(),
  PHONE_MODE: z.enum(["managed", "twilio-relay", "twilio-media", "browser"]).default("twilio-relay"),
  CONTROL_PLANE_URL: optionalUrl,
  DEVICE_ID: z.string().uuid().optional(),
  DEVICE_TOKEN: z.string().min(32).optional(),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default(DEFAULT_USER_MODEL),
  OPENAI_COMPUTER_MODEL: z.string().default(COMPUTER_MODEL),
  OPENAI_RECOVERY_MODEL: z.string().default(RECOVERY_MODEL),
  SPEECH_PROVIDER: z.enum(["openai", "local"]).default("openai"),
  // gpt-transcribe is the accuracy-first model for normal commands. PIN and
  // confirmation turns keep the fast model configurable independently.
  OPENAI_TRANSCRIBE_MODEL: z.string().default("gpt-transcribe"),
  OPENAI_FAST_TRANSCRIBE_MODEL: z.string().default("gpt-4o-transcribe"),
  OPENAI_TTS_MODEL: z.string().default("tts-1"),
  OPENAI_TTS_VOICE: z.string().default("alloy"),
  LOCAL_WHISPER_COMMAND: z.string().optional(),
  LOCAL_PIPER_COMMAND: z.string().optional(),
  LOCAL_PIPER_SAMPLE_RATE: z.coerce.number().default(22050),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().url().default("http://127.0.0.1:8787/auth/google/callback"),
  GOOGLE_REFRESH_TOKEN: z.string().optional(),
  CHROME_EXECUTABLE: z.string().optional(),
  HEADLESS_BROWSER: z.string().default("true"),
  NOTIFY_CHANNEL: z.enum(["sms", "email", "none"]).default("none"),
  NOTIFY_TO: z.string().optional(),
  NOTIFY_EMAIL_WEBHOOK: optionalUrl
});

const env = schema.parse(process.env);

export const config = {
  production: process.env.NODE_ENV === "production",
  port: env.PORT,
  publicBaseUrl: env.PUBLIC_BASE_URL?.replace(/\/$/, ""),
  dataDir: path.resolve(env.DATA_DIR),
  workspaceRoot: path.resolve(env.WORKSPACE_ROOT),
  workflowsFile: path.resolve(env.WORKFLOWS_FILE),
  logLevel: env.LOG_LEVEL,
  dashboardToken: env.DASHBOARD_TOKEN,
  allowedCallers: new Set(env.ALLOWED_CALLERS.split(",").map((v) => v.trim()).filter(Boolean)),
  pairingPin: env.PAIRING_PIN,
  requirePin: env.REQUIRE_PIN.toLowerCase() === "true",
  phoneMode: env.PHONE_MODE,
  controlPlane: {
    url: env.CONTROL_PLANE_URL?.replace(/\/$/, ""), deviceId: env.DEVICE_ID, deviceToken: env.DEVICE_TOKEN
  },
  twilio: {
    accountSid: env.TWILIO_ACCOUNT_SID,
    authToken: env.TWILIO_AUTH_TOKEN,
    webhookAuthToken: env.TWILIO_WEBHOOK_AUTH_TOKEN || env.TWILIO_AUTH_TOKEN,
    phoneNumber: env.TWILIO_PHONE_NUMBER
  },
  openai: {
    apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL, computerModel: env.OPENAI_COMPUTER_MODEL, recoveryModel: env.OPENAI_RECOVERY_MODEL,
    transcribeModel: env.OPENAI_TRANSCRIBE_MODEL, fastTranscribeModel: env.OPENAI_FAST_TRANSCRIBE_MODEL,
    ttsModel: env.OPENAI_TTS_MODEL, ttsVoice: env.OPENAI_TTS_VOICE
  },
  speech: {
    provider: env.SPEECH_PROVIDER, whisperCommand: env.LOCAL_WHISPER_COMMAND,
    piperCommand: env.LOCAL_PIPER_COMMAND, piperSampleRate: env.LOCAL_PIPER_SAMPLE_RATE
  },
  google: {
    clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: env.GOOGLE_REDIRECT_URI, refreshToken: env.GOOGLE_REFRESH_TOKEN
  },
  browser: { executable: env.CHROME_EXECUTABLE, headless: env.HEADLESS_BROWSER.toLowerCase() === "true" },
  notify: { channel: env.NOTIFY_CHANNEL, to: env.NOTIFY_TO, emailWebhook: env.NOTIFY_EMAIL_WEBHOOK }
};

export type AppConfig = typeof config;
