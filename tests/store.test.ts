import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

let dir = "";
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

describe("SQLite task store", () => {
  it("persists tasks and audit events", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "callpilot-test-"));
    const store = new TaskStore(dir); await store.load();
    const now = new Date().toISOString();
    const task: TaskRecord = { id: "t1", callSid: "c1", caller: "+1", createdAt: now, updatedAt: now, status: "listening", title: "test", transcript: [] };
    await store.put(task); store.audit(task.id, "created", { ok: true });
    expect(store.get("t1")?.caller).toBe("+1"); store.close();
    const reopened = new TaskStore(dir); await reopened.load();
    expect(reopened.list()).toHaveLength(1); reopened.close();
  });
  it("maps one dialed number to one user profile", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "callpilot-user-test-"));
    const store = new TaskStore(dir); await store.load();
    store.putUser({
      id: "alice", name: "Alice", phoneNumber: "+13125550100", workspaceRoot: dir,
      allowedCallers: ["+13125550101"], pinHash: "hash", notifyChannel: "none",
      model: "gpt-5.4-nano", enabled: true, createdAt: new Date().toISOString()
    });
    expect(store.getUserByPhone("+13125550100")?.id).toBe("alice");
    expect(store.getUserByPhone("+13125550999")).toBeUndefined();
    store.close();
  });
});
