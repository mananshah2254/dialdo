import path from "node:path";
import { config } from "../config.js";
import { hashPin } from "../security.js";
import { TaskStore } from "../store.js";
import type { UserProfile } from "../types.js";

function arg(name: string) {
  return process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

function e164(value: string, label: string) {
  if (!/^\+[1-9]\d{7,14}$/.test(value)) throw new Error(`${label} must use E.164 format, for example +13125551234.`);
  return value;
}

const store = new TaskStore(config.dataDir);
await store.load();
try {
  const command = process.argv[2] ?? "list";
  if (command === "list") {
    const rows = store.listUsers().map(({ pinHash: _pinHash, ...user }) => user);
    console.table(rows.map((user) => ({ id: user.id, name: user.name, phone: user.phoneNumber ?? "not assigned", model: user.model, enabled: user.enabled })));
  } else if (command === "add" || command === "update") {
    const id = arg("id")?.toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!id) throw new Error("--id is required and may contain letters, numbers, _ and -.");
    const existing = store.getUser(id);
    if (command === "add" && existing) throw new Error(`User ${id} already exists. Use update.`);
    const pin = process.env.DIALDO_USER_PIN || process.env.CALLPILOT_USER_PIN;
    if (!existing && !pin) throw new Error("Set DIALDO_USER_PIN to a 4–12 digit PIN for the new user.");
    const phone = arg("phone") ?? existing?.phoneNumber;
    const callers = arg("callers")?.split(",").filter(Boolean).map((value) => e164(value, "Caller")) ?? existing?.allowedCallers;
    if (!callers?.length) throw new Error("--callers must contain at least one comma-separated E.164 phone number.");
    const notifyChannel = (arg("notify") ?? existing?.notifyChannel ?? "none") as UserProfile["notifyChannel"];
    if (!["email", "sms", "none"].includes(notifyChannel)) throw new Error("--notify must be email, sms, or none.");
    const user: UserProfile = {
      id,
      name: arg("name") ?? existing?.name ?? id,
      phoneNumber: phone ? e164(phone, "Phone") : undefined,
      workspaceRoot: path.resolve(arg("workspace") ?? existing?.workspaceRoot ?? config.workspaceRoot),
      allowedCallers: callers,
      pinHash: pin ? hashPin(pin) : existing!.pinHash,
      notifyChannel,
      notifyTo: arg("notify-to") ?? existing?.notifyTo,
      model: arg("model") ?? existing?.model ?? config.openai.model,
      enabled: arg("enabled") ? arg("enabled") !== "false" : existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? new Date().toISOString()
    };
    store.putUser(user);
    console.log(`${existing ? "Updated" : "Added"} ${user.name} (${user.id}); number: ${user.phoneNumber ?? "not assigned"}.`);
  } else {
    throw new Error("Usage: npm run users -- list | add/update --id=... --name=... --callers=+1... [--phone=+1...] [--workspace=...] [--model=...]");
  }
} finally { store.close(); }
