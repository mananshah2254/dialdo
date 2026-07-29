import { mkdtemp, rename, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

let dir = "";
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe("SQLite task store", () => {
  it("persists tasks and audit events", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dialdo-test-"));
    const store = new TaskStore(dir); await store.load();
    const now = new Date().toISOString();
    const task: TaskRecord = { id: "t1", callSid: "c1", caller: "+1", createdAt: now, updatedAt: now, status: "listening", title: "test", transcript: [] };
    await store.put(task); store.audit(task.id, "created", { ok: true });
    expect(store.get("t1")?.caller).toBe("+1"); store.close();
    const reopened = new TaskStore(dir); await reopened.load();
    expect(reopened.list()).toHaveLength(1); reopened.close();
  });
  it("closes nonterminal tasks after a restart instead of leaving stale active calls", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dialdo-recovery-test-"));
    const store = new TaskStore(dir); await store.load();
    const now = new Date().toISOString();
    await store.put({ id: "interrupted", callSid: "call", caller: "+1", createdAt: now, updatedAt: now, status: "awaiting_confirmation", title: "pending", transcript: [] });
    store.close();
    const reopened = new TaskStore(dir); await reopened.load();
    expect(reopened.get("interrupted")).toMatchObject({ status: "failed", error: "Interrupted before completion because DialDo stopped or restarted." });
    reopened.close();
  });
  it("deletes one task or clears all task history without removing users", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dialdo-clear-test-"));
    const store = new TaskStore(dir); await store.load();
    const now = new Date().toISOString();
    store.putUser({ id: "owner", name: "Owner", workspaceRoot: dir, allowedCallers: ["+1"], pinHash: "hash", notifyChannel: "none", model: "gpt-5.6-terra", enabled: true, createdAt: now });
    await store.put({ id: "one", callSid: "c1", caller: "+1", createdAt: now, updatedAt: now, status: "completed", title: "one", transcript: [] });
    await store.put({ id: "two", callSid: "c2", caller: "+1", createdAt: now, updatedAt: now, status: "completed", title: "two", transcript: [] });
    expect(store.deleteTask("one")).toBe(true);
    expect(store.deleteTask("missing")).toBe(false);
    expect(store.clearTasks()).toBe(1);
    expect(store.list()).toHaveLength(0);
    expect(store.getUser("owner")?.name).toBe("Owner");
    store.close();
  });
  it("maps one dialed number to one user profile", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dialdo-user-test-"));
    const store = new TaskStore(dir); await store.load();
    store.putUser({
      id: "alice", name: "Alice", phoneNumber: "+13125550100", workspaceRoot: dir,
      allowedCallers: ["+13125550101"], pinHash: "hash", notifyChannel: "none",
      model: "gpt-5.6-terra", enabled: true, createdAt: new Date().toISOString()
    });
    expect(store.getUserByPhone("+13125550100")?.id).toBe("alice");
    expect(store.getUserByPhone("+13125550999")).toBeUndefined();
    store.close();
  });
  it("migrates the previous branded database without losing history", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "dialdo-migration-test-"));
    const initial = new TaskStore(dir); await initial.load();
    const now = new Date().toISOString();
    await initial.put({ id: "legacy", callSid: "call", caller: "+1", createdAt: now, updatedAt: now, status: "completed", title: "preserved", transcript: [] });
    initial.close();
    await rename(path.join(dir, "dialdo.sqlite"), path.join(dir, "callpilot.sqlite"));

    const migrated = new TaskStore(dir); await migrated.load();
    expect(migrated.get("legacy")?.title).toBe("preserved");
    migrated.close();
  });
});
