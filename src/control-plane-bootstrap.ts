import { chownSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";

const nodeUid = 1000;
const nodeGid = 1000;
const dataDir = path.resolve(process.env.CONTROL_PLANE_DATA_DIR ?? "/data");

function chownTree(target: string): void {
  const stat = lstatSync(target);
  if (stat.isDirectory()) {
    for (const entry of readdirSync(target)) {
      chownTree(path.join(target, entry));
    }
  }
  chownSync(target, nodeUid, nodeGid);
}

mkdirSync(dataDir, { recursive: true });

if (process.getuid?.() === 0) {
  chownTree(dataDir);
  process.setgroups?.([]);
  process.setgid?.(nodeGid);
  process.setuid?.(nodeUid);
}

await import("./control-plane.js");
