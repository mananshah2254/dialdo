import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ManagedDevice = {
  id: string;
  label: string;
  enabled: boolean;
  createdAt: string;
  lastSeenAt?: string;
};

export type ManagedNumber = {
  phoneNumber: string;
  twilioSid: string;
  deviceId: string;
  routeToken: string;
  createdAt: string;
};

function tokenHash(token: string) {
  return createHash("sha256").update(token).digest();
}

export class ControlPlaneStore {
  private db?: DatabaseSync;

  constructor(private dataDir: string) {}

  async load() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(this.dataDir, "control-plane.sqlite"));
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash BLOB NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_seen_at TEXT
      );
      CREATE TABLE IF NOT EXISTS phone_numbers (
        phone_number TEXT PRIMARY KEY,
        twilio_sid TEXT NOT NULL UNIQUE,
        device_id TEXT NOT NULL UNIQUE,
        route_token TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_phone_route ON phone_numbers(route_token);
    `);
  }

  private database() {
    if (!this.db) throw new Error("ControlPlaneStore is not loaded.");
    return this.db;
  }

  enroll(id: string, token: string, label: string) {
    const existing = this.getDevice(id);
    if (existing) {
      if (!this.authenticate(`${id}.${token}`)) throw Object.assign(new Error("This installation ID is already enrolled."), { statusCode: 409 });
      this.database().prepare("UPDATE devices SET label = ?, enabled = 1 WHERE id = ?").run(label, id);
      return this.getDevice(id)!;
    }
    const createdAt = new Date().toISOString();
    this.database().prepare("INSERT INTO devices(id, label, token_hash, enabled, created_at) VALUES(?, ?, ?, 1, ?)")
      .run(id, label, tokenHash(token), createdAt);
    return { id, label, enabled: true, createdAt } satisfies ManagedDevice;
  }

  authenticate(credential: string | undefined) {
    const separator = credential?.indexOf(".") ?? -1;
    if (!credential || separator < 1) return undefined;
    const id = credential.slice(0, separator); const token = credential.slice(separator + 1);
    const row = this.database().prepare("SELECT token_hash, enabled FROM devices WHERE id = ?").get(id) as { token_hash?: Uint8Array; enabled?: number } | undefined;
    if (!row?.token_hash || !row.enabled) return undefined;
    const expected = Buffer.from(row.token_hash); const actual = tokenHash(token);
    return expected.length === actual.length && timingSafeEqual(expected, actual) ? id : undefined;
  }

  getDevice(id: string): ManagedDevice | undefined {
    const row = this.database().prepare("SELECT id, label, enabled, created_at, last_seen_at FROM devices WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row?.id ? {
      id: String(row.id), label: String(row.label), enabled: Boolean(row.enabled), createdAt: String(row.created_at),
      ...(row.last_seen_at ? { lastSeenAt: String(row.last_seen_at) } : {})
    } : undefined;
  }

  touch(id: string) {
    this.database().prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  }

  assignNumber(number: Omit<ManagedNumber, "createdAt">) {
    const createdAt = new Date().toISOString();
    this.database().prepare("INSERT INTO phone_numbers(phone_number, twilio_sid, device_id, route_token, created_at) VALUES(?, ?, ?, ?, ?)")
      .run(number.phoneNumber, number.twilioSid, number.deviceId, number.routeToken, createdAt);
    return { ...number, createdAt } satisfies ManagedNumber;
  }

  getNumberForDevice(deviceId: string) { return this.numberFrom("device_id", deviceId); }
  getNumberByPhone(phoneNumber: string) { return this.numberFrom("phone_number", phoneNumber); }
  getNumberByRoute(routeToken: string) { return this.numberFrom("route_token", routeToken); }

  private numberFrom(column: "device_id" | "phone_number" | "route_token", value: string): ManagedNumber | undefined {
    const row = this.database().prepare(`SELECT phone_number, twilio_sid, device_id, route_token, created_at FROM phone_numbers WHERE ${column} = ?`).get(value) as Record<string, unknown> | undefined;
    return row?.phone_number ? {
      phoneNumber: String(row.phone_number), twilioSid: String(row.twilio_sid), deviceId: String(row.device_id),
      routeToken: String(row.route_token), createdAt: String(row.created_at)
    } : undefined;
  }

  listAssignedNumbers() {
    return (this.database().prepare("SELECT phone_number FROM phone_numbers").all() as Array<{ phone_number: string }>).map((row) => row.phone_number);
  }

  close() { this.db?.close(); }
}
