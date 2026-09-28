import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export type ManagedDevice = {
  id: string;
  label: string;
  accountId?: string;
  enabled: boolean;
  createdAt: string;
  lastSeenAt?: string;
};

export type ManagedAccount = {
  id: string;
  email: string;
  name: string;
  picture?: string;
  accessApproved: boolean;
  createdAt: string;
  updatedAt: string;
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
  accountId?: string;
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

export type AuthAttemptStatus = {
  status: "pending" | "complete" | "failed" | "expired";
  account?: ManagedAccount;
  error?: string;
};

export type MonthlyUsage = {
  period: string;
  aiRequests: number;
  smsMessages: number;
  callSeconds: number;
  aiEstimatedUsd?: number;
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
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        google_subject TEXT NOT NULL UNIQUE,
        email TEXT NOT NULL,
        name TEXT NOT NULL,
        picture TEXT,
        terms_version TEXT,
        terms_accepted_at TEXT,
        access_approved_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        token_hash BLOB NOT NULL,
        account_id TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE SET NULL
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
        account_id TEXT,
        customer_id TEXT UNIQUE,
        subscription_id TEXT UNIQUE,
        status TEXT,
        current_period_end TEXT,
        cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
        email TEXT,
        status_changed_at TEXT,
        stripe_event_created INTEGER,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE,
        FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS billing_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        processed_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS checkout_attempts (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        id TEXT NOT NULL, created_at TEXT NOT NULL, device_id TEXT NOT NULL,
        price_id TEXT NOT NULL, email TEXT, customer_id TEXT
      );
      CREATE TABLE IF NOT EXISTS retired_subscriptions (
        subscription_id TEXT PRIMARY KEY, retired_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS monthly_usage (
        device_id TEXT NOT NULL,
        period TEXT NOT NULL,
        ai_requests INTEGER NOT NULL DEFAULT 0,
        sms_messages INTEGER NOT NULL DEFAULT 0,
        call_seconds INTEGER NOT NULL DEFAULT 0,
        ai_estimated_usd_micros INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(device_id, period),
        FOREIGN KEY(device_id) REFERENCES devices(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS auth_attempts (
        id TEXT PRIMARY KEY,
        secret_hash BLOB NOT NULL,
        state_hash BLOB NOT NULL UNIQUE,
        device_id TEXT NOT NULL,
        device_token_hash BLOB NOT NULL,
        label TEXT NOT NULL,
        code_verifier TEXT NOT NULL,
        terms_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        completed_at TEXT,
        account_id TEXT,
        error TEXT,
        FOREIGN KEY(account_id) REFERENCES accounts(id) ON DELETE SET NULL
      );
    `);
    const usageColumns = new Set((this.db.prepare("PRAGMA table_info(monthly_usage)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!usageColumns.has("ai_estimated_usd_micros")) this.db.exec("ALTER TABLE monthly_usage ADD COLUMN ai_estimated_usd_micros INTEGER NOT NULL DEFAULT 0");
    const deviceColumns = new Set((this.db.prepare("PRAGMA table_info(devices)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!deviceColumns.has("account_id")) this.db.exec("ALTER TABLE devices ADD COLUMN account_id TEXT REFERENCES accounts(id) ON DELETE SET NULL");
    const billingColumns = new Set((this.db.prepare("PRAGMA table_info(billing_accounts)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!billingColumns.has("account_id")) this.db.exec("ALTER TABLE billing_accounts ADD COLUMN account_id TEXT REFERENCES accounts(id) ON DELETE CASCADE");
    if (!billingColumns.has("status_changed_at")) this.db.exec("ALTER TABLE billing_accounts ADD COLUMN status_changed_at TEXT");
    if (!billingColumns.has("stripe_event_created")) this.db.exec("ALTER TABLE billing_accounts ADD COLUMN stripe_event_created INTEGER");
    const accountColumns = new Set((this.db.prepare("PRAGMA table_info(accounts)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!accountColumns.has("terms_version")) this.db.exec("ALTER TABLE accounts ADD COLUMN terms_version TEXT");
    if (!accountColumns.has("terms_accepted_at")) this.db.exec("ALTER TABLE accounts ADD COLUMN terms_accepted_at TEXT");
    if (!accountColumns.has("access_approved_at")) {
      this.db.exec("ALTER TABLE accounts ADD COLUMN access_approved_at TEXT");
      // Accounts that were already active before the invitation gate existed stay active.
      this.db.exec("UPDATE accounts SET access_approved_at = COALESCE(terms_accepted_at, created_at) WHERE access_approved_at IS NULL");
    }
    // All accounts originate from verified Google sign-in. Invitation approval
    // is no longer required; subscription entitlement remains a separate check.
    this.db.exec("UPDATE accounts SET access_approved_at = COALESCE(terms_accepted_at, created_at) WHERE access_approved_at IS NULL");
    const authColumns = new Set((this.db.prepare("PRAGMA table_info(auth_attempts)").all() as Array<{ name: string }>).map((column) => column.name));
    if (!authColumns.has("terms_version")) this.db.exec("ALTER TABLE auth_attempts ADD COLUMN terms_version TEXT NOT NULL DEFAULT '2026-07-27'");
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_billing_account ON billing_accounts(account_id) WHERE account_id IS NOT NULL");
    this.db.exec("UPDATE billing_accounts SET status_changed_at = updated_at WHERE status_changed_at IS NULL");
    this.db.exec("DELETE FROM auth_attempts WHERE datetime(expires_at) < datetime('now', '-1 day')");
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
    const row = this.database().prepare("SELECT id, label, account_id, enabled, created_at, last_seen_at FROM devices WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row?.id ? {
      id: String(row.id), label: String(row.label), ...(row.account_id ? { accountId: String(row.account_id) } : {}),
      enabled: Boolean(row.enabled), createdAt: String(row.created_at),
      ...(row.last_seen_at ? { lastSeenAt: String(row.last_seen_at) } : {})
    } : undefined;
  }

  getAccountForDevice(deviceId: string): ManagedAccount | undefined {
    const row = this.database().prepare(`
      SELECT a.* FROM accounts a JOIN devices d ON d.account_id = a.id WHERE d.id = ?
    `).get(deviceId) as Record<string, unknown> | undefined;
    return row?.id ? this.accountFromRow(row) : undefined;
  }

  getAccount(accountId: string): ManagedAccount | undefined {
    const row = this.database().prepare("SELECT * FROM accounts WHERE id = ?").get(accountId) as Record<string, unknown> | undefined;
    return row?.id ? this.accountFromRow(row) : undefined;
  }

  hasApprovedAccess(deviceId: string) {
    const row = this.database().prepare(`
      SELECT a.id FROM devices d JOIN accounts a ON a.id = d.account_id
      WHERE d.id = ? AND d.enabled = 1
    `).get(deviceId) as { id?: string } | undefined;
    return Boolean(row?.id);
  }

  approveAccountAccess(deviceId: string) {
    const device = this.getDevice(deviceId);
    if (!device?.accountId) throw Object.assign(new Error("Sign in with Google before entering an access code."), { statusCode: 409 });
    const approvedAt = new Date().toISOString();
    this.database().prepare("UPDATE accounts SET access_approved_at = COALESCE(access_approved_at, ?), updated_at = ? WHERE id = ?")
      .run(approvedAt, approvedAt, device.accountId);
    return this.getAccount(device.accountId)!;
  }

  getActiveDeviceForAccount(accountId: string) {
    const row = this.database().prepare("SELECT id FROM devices WHERE account_id = ? AND enabled = 1 ORDER BY last_seen_at DESC, created_at DESC LIMIT 1")
      .get(accountId) as { id?: string } | undefined;
    return row?.id ? String(row.id) : undefined;
  }

  createAuthAttempt(input: { deviceId: string; deviceToken: string; label: string; state: string; codeVerifier: string; termsVersion?: string; ttlMinutes?: number }) {
    const id = randomUUID();
    const secret = randomBytes(32).toString("base64url");
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + (input.ttlMinutes ?? 10) * 60_000);
    this.database().prepare(`
      INSERT INTO auth_attempts(id, secret_hash, state_hash, device_id, device_token_hash, label, code_verifier, terms_version, created_at, expires_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tokenHash(secret), tokenHash(input.state), input.deviceId, tokenHash(input.deviceToken), input.label, input.codeVerifier, input.termsVersion ?? "2026-07-27", createdAt.toISOString(), expiresAt.toISOString());
    return { id, secret, expiresAt: expiresAt.toISOString() };
  }

  getPendingAuthAttempt(state: string) {
    const row = this.database().prepare("SELECT id, code_verifier, expires_at, completed_at, error FROM auth_attempts WHERE state_hash = ?")
      .get(tokenHash(state)) as Record<string, unknown> | undefined;
    if (!row?.id || row.completed_at || row.error || new Date(String(row.expires_at)) <= new Date()) return undefined;
    return { id: String(row.id), codeVerifier: String(row.code_verifier) };
  }

  failAuthAttempt(state: string, error: string) {
    this.database().prepare("UPDATE auth_attempts SET error = ? WHERE state_hash = ? AND completed_at IS NULL")
      .run(error.slice(0, 300), tokenHash(state));
  }

  completeAuthAttempt(state: string, identity: { subject: string; email: string; name: string; picture?: string }) {
    const attempt = this.database().prepare("SELECT * FROM auth_attempts WHERE state_hash = ?").get(tokenHash(state)) as Record<string, unknown> | undefined;
    if (!attempt?.id || attempt.completed_at || attempt.error || new Date(String(attempt.expires_at)) <= new Date()) {
      throw Object.assign(new Error("This sign-in attempt has expired. Return to DialDo and try again."), { statusCode: 410 });
    }
    const now = new Date().toISOString();
    this.database().exec("BEGIN IMMEDIATE");
    try {
      let accountRow = this.database().prepare("SELECT * FROM accounts WHERE google_subject = ?").get(identity.subject) as Record<string, unknown> | undefined;
      const accountId = accountRow?.id ? String(accountRow.id) : randomUUID();
      if (accountRow?.id) {
        this.database().prepare("UPDATE accounts SET email = ?, name = ?, picture = ?, terms_version = ?, terms_accepted_at = ?, updated_at = ? WHERE id = ?")
          .run(identity.email, identity.name, identity.picture ?? null, String(attempt.terms_version), now, now, accountId);
      } else {
        this.database().prepare("INSERT INTO accounts(id, google_subject, email, name, picture, terms_version, terms_accepted_at, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(accountId, identity.subject, identity.email, identity.name, identity.picture ?? null, String(attempt.terms_version), now, now, now);
      }
      this.database().prepare("UPDATE accounts SET access_approved_at = COALESCE(access_approved_at, ?) WHERE id = ?").run(now, accountId);
      const deviceId = String(attempt.device_id);
      const existingDevice = this.database().prepare("SELECT token_hash, account_id FROM devices WHERE id = ?").get(deviceId) as { token_hash?: Uint8Array; account_id?: string } | undefined;
      const attemptedHash = Buffer.from(attempt.device_token_hash as Uint8Array);
      if (existingDevice?.token_hash) {
        const storedHash = Buffer.from(existingDevice.token_hash);
        if (storedHash.length !== attemptedHash.length || !timingSafeEqual(storedHash, attemptedHash)) throw new Error("This Mac installation identity does not match.");
        if (existingDevice.account_id && existingDevice.account_id !== accountId) throw new Error("This Mac is already connected to another DialDo account.");
        this.database().prepare("UPDATE devices SET label = ?, account_id = ?, enabled = 1 WHERE id = ?").run(String(attempt.label), accountId, deviceId);
      } else {
        this.database().prepare("INSERT INTO devices(id, label, token_hash, account_id, enabled, created_at) VALUES(?, ?, ?, ?, 1, ?)")
          .run(deviceId, String(attempt.label), attemptedHash, accountId, now);
      }
      this.database().prepare("UPDATE devices SET enabled = CASE WHEN id = ? THEN 1 ELSE 0 END WHERE account_id = ?").run(deviceId, accountId);
      const currentNumber = this.getNumberForDevice(deviceId);
      if (!currentNumber) {
        const previousNumber = this.database().prepare(`
          SELECT p.phone_number FROM phone_numbers p JOIN devices d ON d.id = p.device_id
          WHERE d.account_id = ? ORDER BY d.last_seen_at DESC, d.created_at DESC LIMIT 1
        `).get(accountId) as { phone_number?: string } | undefined;
        if (previousNumber?.phone_number) this.database().prepare("UPDATE phone_numbers SET device_id = ? WHERE phone_number = ?").run(deviceId, previousNumber.phone_number);
      }
      const accountBilling = this.database().prepare("SELECT device_id FROM billing_accounts WHERE account_id = ?").get(accountId) as { device_id?: string } | undefined;
      if (accountBilling?.device_id && accountBilling.device_id !== deviceId) {
        const destinationBilling = this.database().prepare("SELECT customer_id, subscription_id FROM billing_accounts WHERE device_id = ?").get(deviceId) as { customer_id?: string; subscription_id?: string } | undefined;
        if (destinationBilling?.customer_id || destinationBilling?.subscription_id) {
          throw new Error("This Mac already has billing state that belongs to another installation.");
        }
        this.database().prepare("DELETE FROM billing_accounts WHERE device_id = ? AND account_id IS NULL").run(deviceId);
        this.database().prepare("UPDATE billing_accounts SET device_id = ?, updated_at = ? WHERE account_id = ?").run(deviceId, now, accountId);
      } else if (!accountBilling?.device_id) {
        this.database().prepare("UPDATE billing_accounts SET account_id = ? WHERE device_id = ? AND account_id IS NULL").run(accountId, deviceId);
      }
      const usageRows = this.database().prepare(`
        SELECT u.period, SUM(u.ai_requests) AS ai_requests, SUM(u.sms_messages) AS sms_messages,
               SUM(u.call_seconds) AS call_seconds, SUM(u.ai_estimated_usd_micros) AS ai_estimated_usd_micros, MAX(u.updated_at) AS updated_at
        FROM monthly_usage u JOIN devices d ON d.id = u.device_id
        WHERE d.account_id = ? GROUP BY u.period
      `).all(accountId) as Array<{ period: string; ai_requests: number; sms_messages: number; call_seconds: number; ai_estimated_usd_micros: number; updated_at: string }>;
      if (usageRows.length) {
        this.database().prepare("DELETE FROM monthly_usage WHERE device_id IN (SELECT id FROM devices WHERE account_id = ?)").run(accountId);
        const insertUsage = this.database().prepare(`
          INSERT INTO monthly_usage(device_id, period, ai_requests, sms_messages, call_seconds, ai_estimated_usd_micros, updated_at)
          VALUES(?, ?, ?, ?, ?, ?, ?)
        `);
        for (const usage of usageRows) insertUsage.run(deviceId, usage.period, usage.ai_requests, usage.sms_messages, usage.call_seconds, Number(usage.ai_estimated_usd_micros ?? 0), usage.updated_at);
      }
      this.database().prepare("UPDATE auth_attempts SET completed_at = ?, account_id = ? WHERE id = ?").run(now, accountId, String(attempt.id));
      this.database().exec("COMMIT");
      accountRow = this.database().prepare("SELECT * FROM accounts WHERE id = ?").get(accountId) as Record<string, unknown>;
      return this.accountFromRow(accountRow);
    } catch (error) {
      this.database().exec("ROLLBACK");
      throw error;
    }
  }

  getAuthAttemptStatus(id: string, secret: string): AuthAttemptStatus | undefined {
    const row = this.database().prepare("SELECT secret_hash, expires_at, completed_at, account_id, error FROM auth_attempts WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    if (!row?.secret_hash) return undefined;
    const expected = Buffer.from(row.secret_hash as Uint8Array); const actual = tokenHash(secret);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return undefined;
    if (row.error) return { status: "failed", error: String(row.error) };
    if (row.completed_at && row.account_id) return { status: "complete", account: this.getAccount(String(row.account_id)) };
    if (new Date(String(row.expires_at)) <= new Date()) return { status: "expired", error: "Sign-in expired. Try again." };
    return { status: "pending" };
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
    const accountId = this.getDevice(deviceId)?.accountId;
    const row = accountId
      ? this.database().prepare("SELECT * FROM billing_accounts WHERE account_id = ? OR device_id = ? ORDER BY CASE WHEN account_id = ? THEN 0 ELSE 1 END LIMIT 1").get(accountId, deviceId, accountId) as Record<string, unknown> | undefined
      : this.database().prepare("SELECT * FROM billing_accounts WHERE device_id = ?").get(deviceId) as Record<string, unknown> | undefined;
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

  getOrCreateCheckoutAttempt(deviceId: string, priceId: string, email?: string, now = new Date()) {
    const account = this.getAccountForDevice(deviceId);
    if (!account || !this.hasApprovedAccess(deviceId)) throw Object.assign(new Error("Sign in with Google first."), { statusCode: 403 });
    const row = this.database().prepare("SELECT * FROM checkout_attempts WHERE account_id = ?").get(account.id) as Record<string, unknown> | undefined;
    // Stripe sessions expire after 31 minutes. Do not create an overlapping
    // session while an earlier one may still accept payment, even after restart.
    if (row?.id && now.getTime() - Date.parse(String(row.created_at)) < 32 * 60_000) {
      return { id: String(row.id), createdAt: String(row.created_at), deviceId: String(row.device_id), priceId: String(row.price_id),
        ...(row.email ? { email: String(row.email) } : {}), ...(row.customer_id ? { customerId: String(row.customer_id) } : {}) };
    }
    const attempt = { id: randomUUID(), createdAt: now.toISOString(), deviceId, priceId, email: account.email || email, customerId: this.getBillingAccount(deviceId)?.customerId };
    this.database().prepare(`INSERT INTO checkout_attempts(account_id, id, created_at, device_id, price_id, email, customer_id)
      VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id) DO UPDATE SET
      id=excluded.id, created_at=excluded.created_at, device_id=excluded.device_id, price_id=excluded.price_id, email=excluded.email, customer_id=excluded.customer_id`)
      .run(account.id, attempt.id, attempt.createdAt, deviceId, priceId, attempt.email ?? null, attempt.customerId ?? null);
    return attempt;
  }

  upsertBillingAccount(input: Omit<BillingAccount, "updatedAt">) {
    const updatedAt = new Date().toISOString();
    const existing = this.getBillingAccount(input.deviceId);
    const targetDeviceId = existing?.deviceId ?? input.deviceId;
    const accountId = input.accountId ?? existing?.accountId ?? this.getDevice(input.deviceId)?.accountId;
    const sameSubscription = Boolean(existing?.subscriptionId && input.subscriptionId && existing.subscriptionId === input.subscriptionId);
    const incomingEvent = input.stripeEventCreated;
    const existingEvent = existing?.stripeEventCreated;
    const retired = input.subscriptionId ? this.database().prepare("SELECT subscription_id FROM retired_subscriptions WHERE subscription_id = ?").get(input.subscriptionId) as { subscription_id?: string } | undefined : undefined;
    if (existing && retired?.subscription_id) return existing;
    if (existing && incomingEvent !== undefined && existingEvent !== undefined) {
      if (incomingEvent < existingEvent) return existing;
      if (sameSubscription && existing.status === "canceled" && input.status !== "canceled" && incomingEvent <= existingEvent) return existing;
    }
    const sameState = Boolean(existing && sameSubscription && (input.status ?? existing.status) === existing.status);
    const statusChangedAt = sameState ? (existing?.statusChangedAt ?? existing?.updatedAt ?? updatedAt) : (input.statusChangedAt ?? updatedAt);
    this.database().exec("SAVEPOINT billing_update");
    try {
      if (existing?.subscriptionId && input.subscriptionId && !sameSubscription) {
        this.database().prepare("INSERT OR IGNORE INTO retired_subscriptions(subscription_id, retired_at) VALUES(?, ?)").run(existing.subscriptionId, updatedAt);
      }
      this.database().prepare(`
      INSERT INTO billing_accounts(device_id, account_id, customer_id, subscription_id, status, current_period_end, cancel_at_period_end, email, status_changed_at, stripe_event_created, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        account_id = COALESCE(excluded.account_id, billing_accounts.account_id),
        customer_id = COALESCE(excluded.customer_id, billing_accounts.customer_id),
        subscription_id = COALESCE(excluded.subscription_id, billing_accounts.subscription_id),
        status = COALESCE(excluded.status, billing_accounts.status),
        current_period_end = CASE WHEN excluded.subscription_id IS NULL OR excluded.subscription_id = billing_accounts.subscription_id
          THEN COALESCE(excluded.current_period_end, billing_accounts.current_period_end) ELSE excluded.current_period_end END,
        cancel_at_period_end = excluded.cancel_at_period_end,
        email = COALESCE(excluded.email, billing_accounts.email),
        status_changed_at = excluded.status_changed_at,
        stripe_event_created = COALESCE(excluded.stripe_event_created, billing_accounts.stripe_event_created),
        updated_at = excluded.updated_at
    `).run(targetDeviceId, accountId ?? null, input.customerId ?? null, input.subscriptionId ?? null, input.status ?? null, input.currentPeriodEnd ?? null, input.cancelAtPeriodEnd ? 1 : 0, input.email ?? null, statusChangedAt, input.stripeEventCreated ?? null, updatedAt);
      const result = this.getBillingAccount(input.deviceId)!;
      this.database().exec("RELEASE billing_update");
      return result;
    } catch (error) {
      this.database().exec("ROLLBACK TO billing_update");
      this.database().exec("RELEASE billing_update");
      throw error;
    }
  }

  recordBillingEvent(eventId: string, eventType: string) {
    const result = this.database().prepare("INSERT OR IGNORE INTO billing_events(event_id, event_type, processed_at) VALUES(?, ?, ?)")
      .run(eventId, eventType, new Date().toISOString());
    return result.changes > 0;
  }

  hasBillingEvent(eventId: string) {
    const row = this.database().prepare("SELECT EXISTS(SELECT 1 FROM billing_events WHERE event_id = ?) AS found")
      .get(eventId) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  getMonthlyUsage(deviceId: string, period = new Date().toISOString().slice(0, 7)): MonthlyUsage {
    deviceId = this.usageOwner(deviceId);
    const row = this.database().prepare("SELECT period, ai_requests, sms_messages, call_seconds, ai_estimated_usd_micros FROM monthly_usage WHERE device_id = ? AND period = ?")
      .get(deviceId, period) as Record<string, unknown> | undefined;
    return {
      period,
      aiRequests: Number(row?.ai_requests ?? 0),
      smsMessages: Number(row?.sms_messages ?? 0),
      callSeconds: Number(row?.call_seconds ?? 0),
      aiEstimatedUsd: Number(row?.ai_estimated_usd_micros ?? 0) / 1_000_000
    };
  }

  recordAiSpend(deviceId: string, usd: number, period = new Date().toISOString().slice(0, 7)) {
    deviceId = this.usageOwner(deviceId);
    if (!Number.isFinite(usd) || usd < 0) throw new Error("AI spend must be non-negative.");
    const micros = Math.ceil(usd * 1_000_000);
    const now = new Date().toISOString();
    this.database().prepare(`
      INSERT INTO monthly_usage(device_id, period, ai_estimated_usd_micros, updated_at) VALUES(?, ?, ?, ?)
      ON CONFLICT(device_id, period) DO UPDATE SET ai_estimated_usd_micros = ai_estimated_usd_micros + excluded.ai_estimated_usd_micros, updated_at = excluded.updated_at
    `).run(deviceId, period, micros, now);
    return this.getMonthlyUsage(deviceId, period);
  }

  incrementMonthlyUsage(deviceId: string, field: "ai_requests" | "sms_messages" | "call_seconds", amount = 1, period = new Date().toISOString().slice(0, 7)) {
    deviceId = this.usageOwner(deviceId);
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
      ...(row.account_id ? { accountId: String(row.account_id) } : {}),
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

  private usageOwner(deviceId: string) {
    const row = this.database().prepare(`
      SELECT COALESCE(
        (SELECT owner.id FROM devices owner WHERE owner.account_id = current.account_id
         ORDER BY owner.enabled DESC, owner.last_seen_at DESC, owner.created_at DESC LIMIT 1),
        current.id
      ) AS id
      FROM devices current WHERE current.id = ?
    `).get(deviceId) as { id?: string } | undefined;
    return row?.id ? String(row.id) : deviceId;
  }

  private accountFromRow(row: Record<string, unknown>): ManagedAccount {
    return {
      id: String(row.id), email: String(row.email), name: String(row.name),
      ...(row.picture ? { picture: String(row.picture) } : {}),
      accessApproved: Boolean(row.access_approved_at),
      createdAt: String(row.created_at), updatedAt: String(row.updated_at)
    };
  }

  close() { this.db?.close(); }
}
