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

export type BillingAccount = {
  deviceId: string;
  customerId?: string;
  subscriptionId?: string;
  status?: string;
  currentPeriodEnd?: string;
  cancelAtPeriodEnd: boolean;
  email?: string;
  statusChangedAt?: string;
  stripeEventCreated?: number;
  updatedAt: string;
};

export type MonthlyUsage = {
  period: string;
  aiRequests: number;
  smsMessages: number;
  callSeconds: number;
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
      CREATE TABLE IF NOT EXISTS billing_accounts (
        device_id TEXT PRIMARY KEY,
        customer_id TEXT UNIQUE,
        subscription_id TEXT UNIQUE,
        status TEXT,
        current_period_end TEXT,
        cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
        email TEXT,
        status_changed_at TEXT,
        stripe_event_created INTEGER,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        processed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS monthly_usage (
        device_id TEXT NOT NULL,
        period TEXT NOT NULL,
        ai_requests INTEGER NOT NULL DEFAULT 0,
        sms_messages INTEGER NOT NULL DEFAULT 0,
        call_seconds INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(device_id, period),
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
      );
    `);
    const billingColumns = new Set((this.db.prepare("PRAGMA table_info(billing_accounts)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!billingColumns.has("status_changed_at")) this.db.exec("ALTER TABLE billing_accounts ADD COLUMN status_changed_at TEXT");
    if (!billingColumns.has("stripe_event_created")) this.db.exec("ALTER TABLE billing_accounts ADD COLUMN stripe_event_created INTEGER");
    this.db.exec("UPDATE billing_accounts SET status_changed_at = updated_at WHERE status_changed_at IS NULL");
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

  getBillingAccount(deviceId: string): BillingAccount | undefined {
    const row = this.database().prepare("SELECT * FROM billing_accounts WHERE device_id = ?").get(deviceId) as Record<string, unknown> | undefined;
    return row?.device_id ? this.billingAccountFromRow(row) : undefined;
  }

  findBillingAccount(input: { customerId?: string; subscriptionId?: string }) {
    if (input.subscriptionId) {
      const row = this.database().prepare("SELECT * FROM billing_accounts WHERE subscription_id = ?").get(input.subscriptionId) as Record<string, unknown> | undefined;
      if (row?.device_id) return this.billingAccountFromRow(row);
    }
    if (input.customerId) {
      const row = this.database().prepare("SELECT * FROM billing_accounts WHERE customer_id = ?").get(input.customerId) as Record<string, unknown> | undefined;
      if (row?.device_id) return this.billingAccountFromRow(row);
    }
    return undefined;
  }

  upsertBillingAccount(input: Omit<BillingAccount, "updatedAt">) {
    const updatedAt = new Date().toISOString();
    const existing = this.getBillingAccount(input.deviceId);
    const sameSubscription = Boolean(existing?.subscriptionId && input.subscriptionId && existing.subscriptionId === input.subscriptionId);
    const incomingEvent = input.stripeEventCreated;
    const existingEvent = existing?.stripeEventCreated;
    if (sameSubscription && existing && incomingEvent !== undefined && existingEvent !== undefined) {
      if (incomingEvent < existingEvent) return existing;
      if (existing.status === "canceled" && input.status !== "canceled" && incomingEvent <= existingEvent) return existing;
    }
    const sameState = Boolean(existing && sameSubscription && (input.status ?? existing.status) === existing.status);
    const statusChangedAt = sameState ? (existing?.statusChangedAt ?? existing?.updatedAt ?? updatedAt) : (input.statusChangedAt ?? updatedAt);
    this.database().prepare(`
      INSERT INTO billing_accounts(device_id, customer_id, subscription_id, status, current_period_end, cancel_at_period_end, email, status_changed_at, stripe_event_created, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        customer_id = COALESCE(excluded.customer_id, billing_accounts.customer_id),
        subscription_id = COALESCE(excluded.subscription_id, billing_accounts.subscription_id),
        status = COALESCE(excluded.status, billing_accounts.status),
        current_period_end = COALESCE(excluded.current_period_end, billing_accounts.current_period_end),
        cancel_at_period_end = excluded.cancel_at_period_end,
        email = COALESCE(excluded.email, billing_accounts.email),
        status_changed_at = excluded.status_changed_at,
        stripe_event_created = COALESCE(excluded.stripe_event_created, billing_accounts.stripe_event_created),
        updated_at = excluded.updated_at
    `).run(input.deviceId, input.customerId ?? null, input.subscriptionId ?? null, input.status ?? null, input.currentPeriodEnd ?? null, input.cancelAtPeriodEnd ? 1 : 0, input.email ?? null, statusChangedAt, input.stripeEventCreated ?? null, updatedAt);
    return this.getBillingAccount(input.deviceId)!;
  }

  recordBillingEvent(eventId: string, eventType: string) {
    const result = this.database().prepare("INSERT OR IGNORE INTO billing_events(event_id, event_type, processed_at) VALUES(?, ?, ?)")
      .run(eventId, eventType, new Date().toISOString());
    return result.changes > 0;
  }

  hasBillingEvent(eventId: string) {
    return Boolean(this.database().prepare("SELECT 1 AS found FROM billing_events WHERE event_id = ?").get(eventId));
  }

  getMonthlyUsage(deviceId: string, period = new Date().toISOString().slice(0, 7)): MonthlyUsage {
    const row = this.database().prepare("SELECT period, ai_requests, sms_messages, call_seconds FROM monthly_usage WHERE device_id = ? AND period = ?")
      .get(deviceId, period) as Record<string, unknown> | undefined;
    return {
      period,
      aiRequests: Number(row?.ai_requests ?? 0),
      smsMessages: Number(row?.sms_messages ?? 0),
      callSeconds: Number(row?.call_seconds ?? 0)
    };
  }

  incrementMonthlyUsage(deviceId: string, field: "ai_requests" | "sms_messages" | "call_seconds", amount = 1, period = new Date().toISOString().slice(0, 7)) {
    if (!Number.isFinite(amount) || amount < 0) throw new Error("Usage amount must be non-negative.");
    const now = new Date().toISOString();
    this.database().prepare(`
      INSERT INTO monthly_usage(device_id, period, ${field}, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(device_id, period) DO UPDATE SET ${field} = ${field} + excluded.${field}, updated_at = excluded.updated_at
    `).run(deviceId, period, Math.round(amount), now);
    return this.getMonthlyUsage(deviceId, period);
  }

  private billingAccountFromRow(row: Record<string, unknown>): BillingAccount {
    return {
      deviceId: String(row.device_id),
      ...(row.customer_id ? { customerId: String(row.customer_id) } : {}),
      ...(row.subscription_id ? { subscriptionId: String(row.subscription_id) } : {}),
      ...(row.status ? { status: String(row.status) } : {}),
      ...(row.current_period_end ? { currentPeriodEnd: String(row.current_period_end) } : {}),
      cancelAtPeriodEnd: Boolean(row.cancel_at_period_end),
      ...(row.email ? { email: String(row.email) } : {}),
      ...(row.status_changed_at ? { statusChangedAt: String(row.status_changed_at) } : {}),
      ...(row.stripe_event_created !== null && row.stripe_event_created !== undefined ? { stripeEventCreated: Number(row.stripe_event_created) } : {}),
      updatedAt: String(row.updated_at)
    };
  }

  close() { this.db?.close(); }
}
