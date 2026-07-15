import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { publishImageArtifact, resolvePublicArtifact } from "../src/artifacts.js";
import { config } from "../src/config.js";
import { isBrowserHistoryFile } from "../src/plugins/high-impact.js";

const created: string[] = [];
afterEach(async () => { await Promise.all(created.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

describe("high-impact safeguards", () => {
  it("removes history databases but never bookmark databases", () => {
    expect(isBrowserHistoryFile("History")).toBe(true); expect(isBrowserHistoryFile("History.db-wal")).toBe(true);
    expect(isBrowserHistoryFile("Bookmarks")).toBe(false); expect(isBrowserHistoryFile("places.sqlite")).toBe(false);
  });
  it("publishes unguessable temporary image artifacts and rejects invalid names", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "callpilot-artifact-")); created.push(root); const image = path.join(root, "shot.png"); await writeFile(image, "png");
    const appConfig = { ...config, dataDir: root, publicBaseUrl: "https://voice.example.test" };
    const url = await publishImageArtifact(appConfig, image); const name = path.basename(new URL(url).pathname);
    expect(name).toMatch(/^[a-f0-9]{64}\.png$/); expect(await resolvePublicArtifact(appConfig, name)).toBeTruthy(); expect(await resolvePublicArtifact(appConfig, "../secret.png")).toBeUndefined();
  });
});
