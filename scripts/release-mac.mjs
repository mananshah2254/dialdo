import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createReadStream } from "node:fs";
import { readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageJson = JSON.parse(await readFile(path.join(projectRoot, "package.json"), "utf8"));
const version = packageJson.version;
const releaseDirectory = path.join(projectRoot, "release");
const appPath = path.join(releaseDirectory, "mac-arm64", "DialDo.app");
const embeddedUpdateConfiguration = path.join(appPath, "Contents", "Resources", "app-update.yml");
const dmgPath = path.join(releaseDirectory, `DialDo-${version}.dmg`);
const zipPath = path.join(releaseDirectory, `DialDo-${version}.zip`);
const zipBlockmapPath = `${zipPath}.blockmap`;
const temporaryNotaryZip = path.join(releaseDirectory, `DialDo-${version}-notary.zip`);
const signingIdentity = process.env.DIALDO_SIGNING_IDENTITY || "Developer ID Application: Manan Shah (86FSBA64MY)";
const notaryProfile = process.env.DIALDO_NOTARY_PROFILE || "DialDoNotary";

function run(command, args, options = {}) {
  console.log(`\n› ${command} ${args.join(" ")}`);
  execFileSync(command, args, { cwd: projectRoot, stdio: "inherit", ...options });
}

async function digest(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  await new Promise((resolve, reject) => {
    const input = createReadStream(file);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("end", resolve);
    input.on("error", reject);
  });
  return hash.digest(encoding);
}

console.log(`Building signed DialDo ${version} for Apple silicon…`);
run("npm", ["run", "pack:mac"]);
await stat(embeddedUpdateConfiguration);
run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath]);

await rm(temporaryNotaryZip, { force: true });
run("ditto", ["-c", "-k", "--keepParent", appPath, temporaryNotaryZip]);
run("xcrun", ["notarytool", "submit", temporaryNotaryZip, "--keychain-profile", notaryProfile, "--wait"]);
run("xcrun", ["stapler", "staple", appPath]);
run("xcrun", ["stapler", "validate", appPath]);
run("spctl", ["--assess", "--type", "execute", "--verbose=2", appPath]);

for (const artifact of [dmgPath, zipPath, `${dmgPath}.blockmap`, zipBlockmapPath, path.join(releaseDirectory, "latest-mac.yml")]) {
  await rm(artifact, { force: true });
}
run(path.join(projectRoot, "node_modules", ".bin", "electron-builder"), [
  "--mac", "dmg", "zip", "--arm64", "--prepackaged", appPath, "--publish", "never"
]);

run("codesign", ["--force", "--sign", signingIdentity, "--identifier", "com.dialdo.mac.dmg", "--timestamp", dmgPath]);
run("codesign", ["--verify", "--verbose=2", dmgPath]);
run("xcrun", ["notarytool", "submit", dmgPath, "--keychain-profile", notaryProfile, "--wait"]);
run("xcrun", ["stapler", "staple", dmgPath]);
run("xcrun", ["stapler", "validate", dmgPath]);
run("spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", "--verbose=2", dmgPath]);

const zipInfo = await stat(zipPath);
const zipSha512 = await digest(zipPath, "sha512", "base64");
const releaseDate = new Date().toISOString();
const updateMetadata = [
  `version: ${version}`,
  "files:",
  `  - url: DialDo-${version}.zip`,
  `    sha512: ${zipSha512}`,
  `    size: ${zipInfo.size}`,
  `path: DialDo-${version}.zip`,
  `sha512: ${zipSha512}`,
  `releaseDate: '${releaseDate}'`,
  ""
].join("\n");
await writeFile(path.join(releaseDirectory, "latest-mac.yml"), updateMetadata, { mode: 0o644 });

const dmgSha256 = await digest(dmgPath, "sha256", "hex");
await writeFile(`${dmgPath}.sha256`, `${dmgSha256}  ${path.basename(dmgPath)}\n`, { mode: 0o644 });
await rm(`${dmgPath}.blockmap`, { force: true });
await rm(temporaryNotaryZip, { force: true });

for (const artifact of [appPath, dmgPath, zipPath, zipBlockmapPath, path.join(releaseDirectory, "latest-mac.yml"), `${dmgPath}.sha256`]) {
  await stat(artifact);
}

console.log(`\nDialDo ${version} is signed, notarized, stapled, and ready to publish.`);
console.log(`Update feed: ${path.join(releaseDirectory, "latest-mac.yml")}`);
