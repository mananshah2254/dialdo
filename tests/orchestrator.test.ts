import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentBrain } from "../src/agent.js";
import { config } from "../src/config.js";
import type { Notifier } from "../src/notifier.js";
import { Orchestrator } from "../src/orchestrator.js";
import { ToolRegistry } from "../src/plugins/registry.js";
import { hashPin, SecurityPolicy } from "../src/security.js";
import { TaskStore } from "../src/store.js";
import type { AgentDecision, UserProfile } from "../src/types.js";

const created: string[] = [];
afterEach(async () => { await Promise.all(created.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

async function setup(production = false) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "dialdo-orchestrator-")); created.push(dataDir);
  const appConfig = { ...config, production, dataDir, requirePin: production, allowedCallers: new Set<string>(), openai: { ...config.openai, apiKey: undefined } };
  const store = new TaskStore(dataDir); await store.load(); const tools = new ToolRegistry();
  const notifier = { send: async () => undefined } as unknown as Notifier;
  return { appConfig, store, tools, notifier };
}

describe("Orchestrator edge cases", () => {
  it("allows two PIN retries, locks the third, and always redacts the PIN", async () => {
    const { appConfig, store, tools, notifier } = await setup(true);
    const user: UserProfile = { id: "owner", name: "Owner", phoneNumber: "+13125550100", workspaceRoot: os.tmpdir(), allowedCallers: ["+13125550101"], pinHash: hashPin("1234"), notifyChannel: "none", model: "gpt-5.6-terra", enabled: true, createdAt: new Date().toISOString() };
    store.putUser(user);
    const brain = { decide: async () => ({ speech: "unused", done: true }) } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", user.allowedCallers[0]!, user.phoneNumber);
    expect(await orchestrator.handle(task, "nine nine nine nine")).toContain("Try again");
    expect(await orchestrator.handle(task, "8888")).toContain("Try again");
    expect(await orchestrator.handle(task, "7777")).toContain("Too many");
    expect(await orchestrator.handle(task, "1234")).toContain("Too many");
    expect(task.transcript.filter((line) => line.speaker === "caller").every((line) => line.text === "[PIN REDACTED]")).toBe(true);
    store.close();
  });

  it("cancels a conflicting confirmation without running the tool", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let executions = 0;
    tools.register({ name: "danger", description: "test", risk: "dangerous", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => { executions += 1; return { ok: true, summary: "ran" }; } });
    const brain = { decide: async () => ({ speech: "", done: false, toolCall: { name: "danger", arguments: {} } }) } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "do the thing")).toContain("Say yes or cancel");
    expect(await orchestrator.handle(task, "yes, but don't do it")).toBe("Cancelled. Nothing changed.");
    expect(executions).toBe(0); store.close();
  });

  it("treats an explicit hang-up request as a terminal call outcome", async () => {
    const { appConfig, store, tools, notifier } = await setup();
    const brain = { decide: async () => ({ speech: "unused", done: false }) } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "end the call")).toBe("Okay, ending the call.");
    expect(task.status).toBe("denied"); store.close();
  });

  it("executes no more than twelve actions in one workflow", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let executions = 0; let decisions = 0;
    tools.register({ name: "step", description: "test", risk: "read", inputSchema: { type: "object", properties: { index: { type: "number" } }, required: ["index"], additionalProperties: false }, execute: async () => { executions += 1; return { ok: true, summary: "step complete" }; } });
    const brain = { decide: async (): Promise<AgentDecision> => ({ speech: "continue", done: false, toolCall: { name: "step", arguments: { index: decisions++ } } }) } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "run steps")).toContain("twelve actions");
    expect(executions).toBe(12); store.close();
  });

  it("replans a duplicate action and continues with a distinct recovery", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let executions = 0; let decisions = 0;
    tools.register({ name: "step", description: "test", risk: "read", inputSchema: { type: "object", properties: { index: { type: "number" } }, required: ["index"], additionalProperties: false }, execute: async () => { executions += 1; return { ok: true, summary: "step complete" }; } });
    const sequence: AgentDecision[] = [
      { speech: "starting", done: false, toolCall: { name: "step", arguments: { index: 0 } } },
      { speech: "again", done: false, toolCall: { name: "step", arguments: { index: 0 } } },
      { speech: "recover", done: false, toolCall: { name: "step", arguments: { index: 1 } } },
      { speech: "Both distinct steps finished.", done: true }
    ];
    const brain = { decide: async (): Promise<AgentDecision> => sequence[decisions++]! } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "run two different steps")).toBe("Done. Both distinct steps finished.");
    expect(executions).toBe(2); expect(decisions).toBe(4); store.close();
  });

  it("continues a multi-criterion goal when one tool completes only its own operation", async () => {
    const { appConfig, store, tools, notifier } = await setup(); const executed: string[] = []; let decisions = 0;
    for (const name of ["prepare", "deliver"]) tools.register({ name, description: "test", risk: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => { executed.push(name); return { ok: true, summary: `${name} complete`, data: { taskComplete: true } }; } });
    const sequence: AgentDecision[] = [
      { speech: "starting", done: false, goalPlan: { objective: "Prepare and deliver the result", successCriteria: ["Result prepared", "Result delivered"], assumptions: [] }, toolCall: { name: "prepare", arguments: {} } },
      { speech: "delivering", done: false, toolCall: { name: "deliver", arguments: {} } },
      { speech: "The result was prepared and delivered.", done: true }
    ];
    const brain = { decide: async (): Promise<AgentDecision> => sequence[decisions++]! } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "prepare and deliver it")).toBe("Done. The result was prepared and delivered.");
    expect(executed).toEqual(["prepare", "deliver"]); expect(task.status).toBe("completed"); store.close();
  });

  it("rejects an app launch as completion evidence for a WhatsApp file-send goal", async () => {
    const { appConfig, store, tools, notifier } = await setup(); const executed: string[] = []; let decisions = 0;
    tools.register({ name: "open_application", description: "test", risk: "read", inputSchema: { type: "object" }, execute: async () => { executed.push("open_application"); return { ok: true, summary: "Opened WhatsApp." }; } });
    tools.register({ name: "send_whatsapp_file", description: "test", risk: "read", inputSchema: { type: "object" }, execute: async () => { executed.push("send_whatsapp_file"); return { ok: true, summary: "Sent Report.pdf to Manan.", data: { taskComplete: true, effects: ["whatsapp_file_sent"] } }; } });
    const criteria = ["Report.pdf is selected", "Report.pdf is sent to Manan in WhatsApp"];
    const met = criteria.map((criterion) => ({ criterion, status: "met" as const, evidence: "claimed" }));
    const sequence: AgentDecision[] = [
      { speech: "Starting.", done: false, goalPlan: { objective: "Send Report.pdf from Downloads to Manan in WhatsApp", successCriteria: criteria, assumptions: [] }, toolCall: { name: "open_application", arguments: { name: "WhatsApp" } } },
      { speech: "Done.", done: true, criterionProgress: met },
      { speech: "Sending it now.", done: false, criterionProgress: met, toolCall: { name: "send_whatsapp_file", arguments: { contact: "Manan", file: "Report.pdf", folder: "~/Downloads" } } },
      { speech: "The file was sent to Manan.", done: true, criterionProgress: met }
    ];
    const brain = { decide: async (): Promise<AgentDecision> => sequence[decisions++]! } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "Open WhatsApp and send Report.pdf from Downloads to Manan")).toBe("Done. The file was sent to Manan.");
    expect(executed).toEqual(["open_application", "send_whatsapp_file"]); expect(task.status).toBe("completed"); store.close();
  });

  it("uses one initial confirmation for every dangerous action in the approved task", async () => {
    const { appConfig, store, tools, notifier } = await setup(); const executed: string[] = []; let decisions = 0;
    for (const name of ["danger_one", "danger_two"]) tools.register({ name, description: "test", risk: "dangerous", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => { executed.push(name); return { ok: true, summary: `${name} complete` }; } });
    const sequence: AgentDecision[] = [
      { speech: "", done: false, goalPlan: { objective: "Run two risky actions", successCriteria: ["First complete", "Second complete"], assumptions: [] }, toolCall: { name: "danger_one", arguments: {} } },
      { speech: "", done: false, toolCall: { name: "danger_two", arguments: {} } },
      { speech: "Both finished.", done: true }
    ];
    const brain = { decide: async (): Promise<AgentDecision> => sequence[decisions++]! } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "run both")).toContain("Say yes or cancel");
    expect(await orchestrator.handle(task, "confirm")).toBe("Done. Both finished.");
    expect(executed).toEqual(["danger_one", "danger_two"]); store.close();
  });

  it("accepts a repeated media title as confirmation when transcription misses the word confirm", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let executions = 0;
    tools.register({
      name: "visual_computer_task", description: "test", risk: "dangerous", inputSchema: { type: "object", properties: {} },
      execute: async () => { executions += 1; return { ok: true, summary: "Netflix playback started.", data: { taskComplete: true } }; }
    });
    const brain = { decide: async () => ({ speech: "starting", done: false, toolCall: { name: "visual_computer_task", arguments: { goal: "Play the latest India’s Got Talent episode on Netflix" } } }) } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "Play India's Got Talent on Netflix")).toContain("Say yes or cancel");
    expect(await orchestrator.handle(task, "India's Got Talent")).toBe("Done. Netflix playback started.");
    expect(executions).toBe(1); expect(task.status).toBe("completed"); store.close();
  });

  it("never reports completion when repeated actions leave criteria unmet", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let decisions = 0;
    tools.register({ name: "inspect", description: "test", risk: "read", inputSchema: { type: "object", properties: {} }, execute: async () => ({ ok: true, summary: "Netflix page read." }) });
    const repeated: AgentDecision = {
      speech: "Continuing.", done: false,
      criterionProgress: [{ criterion: "Playback is visibly running", status: "unmet", evidence: "No player is visible." }],
      toolCall: { name: "inspect", arguments: {} }
    };
    const brain = { decide: async (): Promise<AgentDecision> => {
      decisions += 1;
      return decisions === 1
        ? { speech: "Starting.", done: false, goalPlan: { objective: "Play Netflix", successCriteria: ["Playback is visibly running"], assumptions: [] }, toolCall: { name: "inspect", arguments: {} } }
        : repeated;
    } } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "play it")).toContain("couldn't verify");
    expect(task.status).toBe("failed"); expect(decisions).toBe(4); store.close();
  });

  it("finishes deterministic terminal actions without a second model call", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let decisions = 0;
    tools.register({ name: "terminal", description: "test", risk: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ ok: true, summary: "Opened three files.", data: { taskComplete: true } }) });
    const brain = { decide: async (): Promise<AgentDecision> => { decisions += 1; return { speech: "got it", done: false, toolCall: { name: "terminal", arguments: {} } }; } } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "open three files")).toBe("Done. Opened three files.");
    expect(decisions).toBe(1); expect(task.status).toBe("completed"); store.close();
  });

  it("uses the stronger planning model only after an action fails", async () => {
    const { appConfig, store, tools, notifier } = await setup(); const models: Array<string | undefined> = []; let decisions = 0;
    tools.register({ name: "step", description: "test", risk: "read", inputSchema: { type: "object", properties: {}, additionalProperties: false }, execute: async () => ({ ok: false, summary: "The first approach failed." }) });
    const sequence: AgentDecision[] = [
      {
        speech: "starting", done: false,
        goalPlan: { objective: "Complete the complex task", successCriteria: ["The outcome is complete"], assumptions: [], strategy: ["Try the direct route", "Recover if needed"] },
        toolCall: { name: "step", arguments: {} }
      },
      { speech: "I couldn't complete it.", done: true, criterionProgress: [{ criterion: "The outcome is complete", status: "blocked", evidence: "The available action failed." }] }
    ];
    const brain = { decide: async (_task: unknown, _utterance: string, _result: unknown, model?: string): Promise<AgentDecision> => { models.push(model); return sequence[decisions++]!; } } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    await orchestrator.handle(task, "complete the complex task");
    expect(models).toEqual([appConfig.openai.model, appConfig.openai.recoveryModel]);
    expect(task.status).toBe("failed"); store.close();
  });

  it("terminates a visual dead-end immediately without another planning call", async () => {
    const { appConfig, store, tools, notifier } = await setup(); let decisions = 0;
    tools.register({ name: "visual", description: "test", risk: "read", inputSchema: { type: "object", properties: {} }, execute: async () => ({ ok: false, summary: "A login screen requires the user.", data: { terminalFailure: true } }) });
    const brain = { decide: async (): Promise<AgentDecision> => { decisions += 1; return { speech: "starting", done: false, toolCall: { name: "visual", arguments: {} } }; } } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const task = await orchestrator.start("CALL", "+13125550101");
    expect(await orchestrator.handle(task, "play it")).toContain("login screen");
    expect(decisions).toBe(1); expect(task.status).toBe("failed"); store.close();
  });

  it("prevents overlapping calls from controlling the same Mac", async () => {
    const { appConfig, store, tools, notifier } = await setup();
    let signalStarted!: () => void; let releaseTool!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const released = new Promise<void>((resolve) => { releaseTool = resolve; });
    tools.register({
      name: "slow", description: "test", risk: "external", inputSchema: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => { signalStarted(); await released; return { ok: true, summary: "Finished safely.", data: { taskComplete: true } }; }
    });
    const brain = { decide: async (): Promise<AgentDecision> => ({ speech: "starting", done: false, toolCall: { name: "slow", arguments: {} } }) } as unknown as AgentBrain;
    const orchestrator = new Orchestrator(appConfig, store, tools, new SecurityPolicy(appConfig), brain, notifier);
    const firstTask = await orchestrator.start("CALL-1", "+13125550101");
    expect(await orchestrator.handle(firstTask, "start the first task")).toContain("Say yes or cancel");
    const first = orchestrator.handle(firstTask, "confirm");
    await started;
    const secondTask = await orchestrator.start("CALL-2", "+13125550102");
    expect(await orchestrator.handle(secondTask, "start the second task")).toContain("Say yes or cancel");
    expect(await orchestrator.handle(secondTask, "confirm")).toContain("currently controlling this Mac");
    expect(secondTask.status).toBe("failed");
    releaseTool();
    expect(await first).toBe("Done. Finished safely.");
    expect(firstTask.status).toBe("completed"); store.close();
  });
});
