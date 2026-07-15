import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const appPath = path.resolve(process.argv[2] || "release/mac-arm64/CallPilot.app");

try {
  await execFileAsync("codesign", ["--verify", "--deep", "--strict", appPath]);
  console.log(`preserving valid existing signature: ${appPath}`);
} catch {
  const entitlements = path.resolve("build/entitlements.mac.plist");
  await execFileAsync("codesign", ["--force", "--deep", "--sign", "-", "--options", "runtime", "--entitlements", entitlements, appPath]);
  await execFileAsync("codesign", ["--verify", "--deep", "--strict", appPath]);
  console.log(`applied verified ad-hoc development signature: ${appPath}`);
}
