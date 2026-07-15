import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = "2026.7.1";
const assets = {
  arm64: { name: "cloudflared-darwin-arm64.tgz", sha256: "6d4b59383cdad387834d7ae5704fc512882b2d078074bf5770e02b186a0981ed" },
  x64: { name: "cloudflared-darwin-amd64.tgz", sha256: "05871d772745b0f8398c7be89113a0b178474936ff20638b3b07c0e7262f717e" }
};
const requested = process.argv[2] ?? process.arch;
const architectures = requested === "all" || requested === "universal" ? ["arm64", "x64"] : [requested];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."); const vendor = path.join(root, "vendor", "cloudflared");

if (architectures.length === 1) {
  const excluded = architectures[0] === "arm64" ? "x64" : "arm64";
  await rm(path.join(vendor, excluded), { recursive: true, force: true });
}

for (const architecture of architectures) {
  const asset = assets[architecture]; if (!asset) throw new Error(`Unsupported cloudflared architecture: ${architecture}`);
  const destination = path.join(vendor, architecture, "cloudflared");
  try {
    const existing = await readFile(path.join(vendor, architecture, "VERSION"), "utf8");
    if (existing.trim() === VERSION) { console.log(`cloudflared ${VERSION} ${architecture} already present`); continue; }
  } catch { /* download the pinned release */ }
  const url = `https://github.com/cloudflare/cloudflared/releases/download/${VERSION}/${asset.name}`;
  const response = await fetch(url); if (!response.ok) throw new Error(`cloudflared download failed (${response.status})`);
  const archive = Buffer.from(await response.arrayBuffer()); const digest = createHash("sha256").update(archive).digest("hex");
  if (digest !== asset.sha256) throw new Error(`cloudflared checksum mismatch for ${architecture}`);
  const folder = path.join(vendor, architecture); const temporary = path.join(folder, asset.name); await rm(folder, { recursive: true, force: true }); await mkdir(folder, { recursive: true }); await writeFile(temporary, archive, { mode: 0o600 });
  const extracted = spawnSync("tar", ["-xzf", temporary, "-C", folder], { stdio: "inherit" }); if (extracted.status !== 0) throw new Error(`Could not extract cloudflared for ${architecture}`);
  await rm(temporary, { force: true }); await chmod(destination, 0o755); await writeFile(path.join(folder, "VERSION"), `${VERSION}\n`);
  console.log(`downloaded verified cloudflared ${VERSION} ${architecture}`);
}

await mkdir(vendor, { recursive: true });
const license = await fetch(`https://raw.githubusercontent.com/cloudflare/cloudflared/${VERSION}/LICENSE`).then((response) => { if (!response.ok) throw new Error(`License download failed (${response.status})`); return response.text(); });
await writeFile(path.join(vendor, "LICENSE"), license, { mode: 0o644 });
