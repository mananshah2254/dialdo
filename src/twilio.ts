import type { Request } from "express";
import twilio from "twilio";
import type { AppConfig } from "./config.js";
import { logger } from "./logger.js";

export function validateTwilioRequest(req: Request, config: AppConfig) {
  if (!config.twilio.webhookAuthToken || !config.publicBaseUrl) return process.env.NODE_ENV !== "production";
  const signature = req.header("x-twilio-signature") ?? "";
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody?.toString("utf8") ?? "";
  const rawParams = rawBody ? Object.fromEntries(new URLSearchParams(rawBody)) : undefined;
  const forwardedProto = req.header("x-forwarded-proto")?.split(",")[0]?.trim();
  const forwardedHost = req.header("x-forwarded-host")?.split(",")[0]?.trim();
  const urls = [...new Set([
    `${config.publicBaseUrl}${req.originalUrl}`,
    forwardedProto && forwardedHost ? `${forwardedProto}://${forwardedHost}${req.originalUrl}` : undefined
  ].filter((value): value is string => Boolean(value)))];
  for (const url of urls) {
    for (const params of [req.body as Record<string, string>, rawParams]) {
      if (!params) continue;
      try { if (twilio.validateRequest(config.twilio.webhookAuthToken, signature, url, params)) return true; }
      catch { /* malformed signatures are rejected below */ }
    }
  }
  logger.warn({
    signaturePresent: Boolean(signature), signatureLength: signature.length, urlCandidates: urls,
    bodyKeys: Object.keys((req.body ?? {}) as Record<string, unknown>).sort(), rawBodyBytes: Buffer.byteLength(rawBody)
  }, "Twilio signature validation failed");
  return false;
}

export function voiceXml(config: AppConfig, pinRequired = config.requirePin && Boolean(config.pairingPin)) {
  if (!config.publicBaseUrl) throw new Error("PUBLIC_BASE_URL is required for live calls.");
  const wsUrl = config.publicBaseUrl.replace(/^http/, "ws") + "/voice-stream";
  const response = new twilio.twiml.VoiceResponse();
  const connect = response.connect({ action: `${config.publicBaseUrl}/twilio/complete` });
  connect.conversationRelay({
    url: wsUrl,
    welcomeGreeting: pinRequired ? "Automated assistant. Say your PIN." : "CallPilot here. What do you need?",
    welcomeGreetingInterruptible: "speech",
    language: "en-US",
    interruptible: "speech",
    preemptible: true
  });
  return response.toString();
}

export function completionVoiceXml(speech?: string) {
  const response = new twilio.twiml.VoiceResponse();
  const concise = String(speech ?? "").replace(/\s+/g, " ").trim().slice(0, 500);
  if (concise) response.say(concise);
  response.hangup();
  return response.toString();
}

function xmlEscape(value: string) {
  return value.replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char]!);
}

export function mediaVoiceXml(config: AppConfig, caller: string, calledNumber: string, pinRequired = config.requirePin && Boolean(config.pairingPin)) {
  if (!config.publicBaseUrl) throw new Error("PUBLIC_BASE_URL is required for live calls.");
  const wsUrl = config.publicBaseUrl.replace(/^http/, "ws") + "/media-stream";
  const greeting = pinRequired
    ? "Automated assistant. Say your PIN."
    : "CallPilot here. What do you need?";
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say>${xmlEscape(greeting)}</Say><Connect><Stream url="${xmlEscape(wsUrl)}"><Parameter name="caller" value="${xmlEscape(caller)}" /><Parameter name="calledNumber" value="${xmlEscape(calledNumber)}" /></Stream></Connect><Hangup/></Response>`;
}

export function validateTwilioWebSocket(signature: string | undefined, config: AppConfig, path: string) {
  if (!config.twilio.webhookAuthToken || !config.publicBaseUrl) return !config.production;
  const url = `${config.publicBaseUrl.replace(/^http/, "ws")}${path}`;
  try { return twilio.validateRequest(config.twilio.webhookAuthToken, signature ?? "", url, {}); }
  catch { return false; }
}
