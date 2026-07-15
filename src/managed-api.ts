import type { AppConfig } from "./config.js";

function managedCredential(config: AppConfig) {
  const { url, deviceId, deviceToken } = config.controlPlane;
  if (!url || !deviceId || !deviceToken) throw new Error("The managed CallPilot service is not configured.");
  return { url, authorization: `Bearer ${deviceId}.${deviceToken}` };
}

export async function managedRequest<T extends Record<string, unknown>>(config: AppConfig, pathname: string, options: { method?: string; body?: Record<string, unknown> } = {}) {
  const managed = managedCredential(config);
  const response = await fetch(`${managed.url}${pathname}`, {
    method: options.method ?? "GET",
    headers: { authorization: managed.authorization, "content-type": "application/json" },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    signal: AbortSignal.timeout(30_000)
  });
  const result = await response.json().catch(() => ({})) as T & { error?: string };
  if (!response.ok) throw Object.assign(new Error(result.error || `Managed service request failed (${response.status}).`), { statusCode: response.status, data: result });
  return result;
}

export async function sendManagedSms(config: AppConfig, input: { to: string; body: string; mediaUrl?: string }) {
  const managed = managedCredential(config);
  const response = await fetch(`${managed.url}/v1/twilio/messages`, {
    method: "POST", headers: { authorization: managed.authorization, "content-type": "application/json" },
    body: JSON.stringify(input), signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new Error(result.error || `Managed SMS failed (${response.status}).`);
  }
}

export async function uploadManagedArtifact(config: AppConfig, bytes: Buffer, contentType: "image/png" | "image/jpeg") {
  const managed = managedCredential(config);
  const response = await fetch(`${managed.url}/v1/artifacts`, {
    method: "POST", headers: { authorization: managed.authorization, "content-type": contentType },
    body: new Uint8Array(bytes), signal: AbortSignal.timeout(30_000)
  });
  const result = await response.json().catch(() => ({})) as { url?: string; error?: string };
  if (!response.ok || !result.url) throw new Error(result.error || `Screenshot upload failed (${response.status}).`);
  return result.url;
}
