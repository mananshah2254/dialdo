import { access, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

if (process.platform !== "darwin") {
  console.log("Skipping macOS native dependency preparation on this platform.");
  process.exit(0);
}

const root = process.cwd();
const requested = process.argv[2] ?? "all";
if (!["arm64", "x64", "all", "universal"].includes(requested)) {
  throw new Error(`Unsupported macOS native dependency target: ${requested}`);
}
const architectures = requested === "all" || requested === "universal" ? ["arm64", "x64"] : [requested];
const canvasPackage = JSON.parse(
  await readFile(path.join(root, "node_modules", "@napi-rs", "canvas", "package.json"), "utf8"),
);

const packages = architectures.map((architecture) => `@napi-rs/canvas-darwin-${architecture}`).map((name) => {
  const version = canvasPackage.optionalDependencies?.[name];
  if (!version) {
    throw new Error(`The installed @napi-rs/canvas package does not declare ${name}.`);
  }
  return { name, version };
});

const missing = [];
for (const item of packages) {
  try {
    await access(path.join(root, "node_modules", ...item.name.split("/"), "package.json"));
  } catch {
    missing.push(`${item.name}@${item.version}`);
  }
}

if (missing.length > 0) {
  const result = spawnSync("npm", ["install", "--force", "--no-save", ...missing], {
    cwd: root,
    stdio: "inherit",
  });

  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Unable to install macOS native dependencies (npm exit ${result.status}).`);
  }
}

for (const architecture of ["arm64", "x64"]) {
  if (!architectures.includes(architecture)) {
    await rm(path.join(root, "node_modules", "@napi-rs", `canvas-darwin-${architecture}`), { recursive: true, force: true });
  }
}

console.log(`macOS native PDF dependencies are ready for ${architectures.join(" and ")}.`);
