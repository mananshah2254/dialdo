import type { AppConfig } from "./config.js";

type ResponseContent = { type?: unknown; text?: unknown };
type ResponseOutput = { content?: unknown };

export function responseText(response: { output_text?: unknown; output?: unknown }) {
  if (typeof response.output_text === "string" && response.output_text.trim()) return response.output_text;
  const output = Array.isArray(response.output) ? response.output as ResponseOutput[] : [];
  return output.flatMap((item) => Array.isArray(item.content) ? item.content as ResponseContent[] : [])
    .filter((item) => item.type === "output_text" && typeof item.text === "string")
    .map((item) => String(item.text)).join("\n").trim();
}

export function hasOpenAI(config: AppConfig) {
  return Boolean(config.openai.apiKey || (config.controlPlane.url && config.controlPlane.deviceId && config.controlPlane.deviceToken));
}

export function openAIEndpoint(config: AppConfig, path: "responses" | "audio/transcriptions" | "audio/speech") {
  return config.controlPlane.url && config.controlPlane.deviceId && config.controlPlane.deviceToken
    ? `${config.controlPlane.url}/v1/openai/${path}`
    : `https://api.openai.com/v1/${path}`;
}

export function openAIHeaders(config: AppConfig, headers: Record<string, string> = {}) {
  const managed = Boolean(config.controlPlane.url && config.controlPlane.deviceId && config.controlPlane.deviceToken);
  const credential = managed ? `${config.controlPlane.deviceId}.${config.controlPlane.deviceToken}` : config.openai.apiKey;
  if (!credential) throw new Error("OpenAI is not configured.");
  return { authorization: `Bearer ${credential}`, ...headers };
}
