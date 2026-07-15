import { randomBytes } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { uploadManagedArtifact } from "./managed-api.js";

const ARTIFACT_TTL_MS = 60 * 60_000;
const TOKEN_PATTERN = /^[a-f0-9]{64}\.(?:png|jpg|jpeg)$/;

export function artifactFolder(config: AppConfig) { return path.join(config.dataDir, "public-artifacts"); }

export async function publishImageArtifact(config: AppConfig, source: string) {
  const extension = path.extname(source).toLowerCase(); if (![".png", ".jpg", ".jpeg"].includes(extension)) throw new Error("Only PNG or JPEG screenshots can be published.");
  if (config.controlPlane.url && config.controlPlane.deviceId && config.controlPlane.deviceToken) {
    return uploadManagedArtifact(config, await readFile(source), extension === ".png" ? "image/png" : "image/jpeg");
  }
  if (!config.publicBaseUrl) throw new Error("PUBLIC_BASE_URL is required to send a screenshot by MMS.");
  const folder = artifactFolder(config); await mkdir(folder, { recursive: true, mode: 0o700 });
  const now = Date.now();
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile() || !TOKEN_PATTERN.test(entry.name)) continue;
    try { if (now - (await stat(path.join(folder, entry.name))).mtimeMs > ARTIFACT_TTL_MS) await rm(path.join(folder, entry.name), { force: true }); } catch { /* best-effort cleanup */ }
  }
  const name = `${randomBytes(32).toString("hex")}${extension}`; await copyFile(source, path.join(folder, name));
  return `${config.publicBaseUrl}/public-artifacts/${name}`;
}

export async function resolvePublicArtifact(config: AppConfig, name: string) {
  if (!TOKEN_PATTERN.test(name)) return undefined;
  const file = path.join(artifactFolder(config), name);
  try { if (Date.now() - (await stat(file)).mtimeMs > ARTIFACT_TTL_MS) { await rm(file, { force: true }); return undefined; } }
  catch { return undefined; }
  return file;
}
