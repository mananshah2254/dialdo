import { EventEmitter } from "node:events";
import { access, mkdir, rename } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TaskRecord, UserProfile } from "./types.js";

export class TaskStore extends EventEmitter {
  private db?: DatabaseSync;

  constructor(private dataDir: string) { super(); }

  async load() {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const databaseFile = path.join(this.dataDir, "dialdo.sqlite");
    const legacyDatabaseFile = path.join(this.dataDir, "callpilot.sqlite");
    try {
      await access(databaseFile);
    } catch {
      try {
        await access(legacyDatabaseFile);
        for (const suffix of ["", "-wal", "-shm"]) {
          try { await rename(`${legacyDatabaseFile}${suffix}`, `${databaseFile}${suffix}`); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    this.db = new DatabaseSync(databaseFile);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        call_sid TEXT NOT NULL,
        caller TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        status TEXT NOT NULL,
        title TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_tasks_caller ON tasks(caller, created_at DESC);
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        phone_number TEXT UNIQUE,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_users_phone ON users(phone_number);
      CREATE TABLE IF NOT EXISTS audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        at TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        FOREIGN KEY(task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );
    `);
    const phoneColumn = this.db.prepare("PRAGMA table_info(users)").all()
      .find((column) => (column as { name: string }).name === "phone_number") as { notnull: number } | undefined;
    if (phoneColumn?.notnull) {
      this.db.exec(`
        BEGIN;
        ALTER TABLE users RENAME TO users_legacy;
        CREATE TABLE users (
          id TEXT PRIMARY KEY,
          phone_number TEXT UNIQUE,
          name TEXT NOT NULL,
          enabled INTEGER NOT NULL,
          payload_json TEXT NOT NULL
        );
        INSERT INTO users SELECT id, NULLIF(phone_number, ''), name, enabled, payload_json FROM users_legacy;
        DROP TABLE users_legacy;
        CREATE INDEX idx_users_phone ON users(phone_number);
        COMMIT;
      `);
    }
    const interrupted = this.db.prepare("SELECT payload_json FROM tasks WHERE status IN ('authenticating', 'listening', 'awaiting_confirmation', 'running')").all() as Array<{ payload_json: string }>;
    const interruptedAt = new Date().toISOString();
    const recover = this.db.prepare("UPDATE tasks SET updated_at = ?, status = 'failed', payload_json = ? WHERE id = ?");
    for (const row of interrupted) {
      const task = JSON.parse(row.payload_json) as TaskRecord;
      task.status = "failed"; task.updatedAt = interruptedAt;
      task.error = "Interrupted before completion because DialDo stopped or restarted.";
      recover.run(interruptedAt, JSON.stringify(task), task.id);
    }
  }

  private database() {
    if (!this.db) throw new Error("TaskStore is not loaded.");
    return this.db;
  }

  list(): TaskRecord[] {
    const rows = this.database().prepare("SELECT payload_json FROM tasks ORDER BY created_at DESC").all() as Array<{ payload_json: string }>;
    return rows.map((row) => JSON.parse(row.payload_json) as TaskRecord);
  }

  get(id: string): TaskRecord | undefined {
    const row = this.database().prepare("SELECT payload_json FROM tasks WHERE id = ?").get(id) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) as TaskRecord : undefined;
  }

  deleteTask(id: string) {
    const result = this.database().prepare("DELETE FROM tasks WHERE id = ?").run(id);
    return Number(result.changes) > 0;
  }

  clearTasks() {
    const result = this.database().prepare("DELETE FROM tasks").run();
    return Number(result.changes);
  }

  async put(task: TaskRecord) {
    task.updatedAt = new Date().toISOString();
    this.database().prepare(`
      INSERT INTO tasks(id, call_sid, caller, created_at, updated_at, status, title, payload_json)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        updated_at=excluded.updated_at, status=excluded.status, title=excluded.title, payload_json=excluded.payload_json
    `).run(task.id, task.callSid, task.caller, task.createdAt, task.updatedAt, task.status, task.title, JSON.stringify(task));
    this.emit("change", task);
    return task;
  }

  audit(taskId: string, eventType: string, detail: unknown) {
    this.database().prepare("INSERT INTO audit_events(task_id, at, event_type, detail_json) VALUES(?, ?, ?, ?)")
      .run(taskId, new Date().toISOString(), eventType, JSON.stringify(detail ?? {}));
  }

  listUsers(): UserProfile[] {
    const rows = this.database().prepare("SELECT payload_json FROM users ORDER BY name").all() as Array<{ payload_json: string }>;
    return rows.map((row) => JSON.parse(row.payload_json) as UserProfile);
  }

  getUser(id: string): UserProfile | undefined {
    const row = this.database().prepare("SELECT payload_json FROM users WHERE id = ?").get(id) as { payload_json: string } | undefined;
    return row ? JSON.parse(row.payload_json) as UserProfile : undefined;
  }

  getUserByPhone(phoneNumber: string): UserProfile | undefined {
    if (!phoneNumber) return undefined;
    const row = this.database().prepare("SELECT payload_json FROM users WHERE phone_number = ? AND enabled = 1").get(phoneNumber) as { payload_json?: unknown } | undefined;
    return typeof row?.payload_json === "string" ? JSON.parse(row.payload_json) as UserProfile : undefined;
  }

  putUser(user: UserProfile) {
    this.database().prepare(`INSERT INTO users(id, phone_number, name, enabled, payload_json) VALUES(?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET phone_number=excluded.phone_number, name=excluded.name, enabled=excluded.enabled, payload_json=excluded.payload_json`)
      .run(user.id, user.phoneNumber ?? null, user.name, user.enabled ? 1 : 0, JSON.stringify(user));
    return user;
  }

  close() { this.db?.close(); }
}
