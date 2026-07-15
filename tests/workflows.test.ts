import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { createRegistry } from "../src/plugins/builtins.js";
import type { ToolContext } from "../src/types.js";

const created: string[] = [];
afterEach(async () => { await Promise.all(created.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

describe("semantic workflows", () => {
  it("matches a natural alias and executes each bounded step once", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "callpilot-workflow-")); created.push(root); const file = path.join(root, "workflows.json");
    await writeFile(file, JSON.stringify({ morning_setup: { aliases: ["start my workday"], steps: [{ tool: "test_step", input: { value: 1 } }, { tool: "test_step", input: { value: 2 } }] } }));
    const registry = createRegistry({ ...config, workspaceRoot: root, workflowsFile: file }); const values: number[] = [];
    registry.register({ name: "test_step", description: "test", risk: "read", inputSchema: { type: "object" }, execute: async (input) => { values.push(Number(input.value)); return { ok: true, summary: "done" }; } });
    const context: ToolContext = { caller: "+13125550101", taskId: "test", userId: "test", workspaceRoot: root };
    const result = await registry.get("run_workflow")!.execute({ name: "start my workday" }, context);
    expect(result.ok).toBe(true); expect(values).toEqual([1, 2]); expect(result.data).toMatchObject({ taskComplete: true });
  });
});
