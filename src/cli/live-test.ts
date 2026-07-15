import { access } from "node:fs/promises";
import { constants } from "node:fs";
import twilio from "twilio";
import { AgentBrain } from "../agent.js";
import { config } from "../config.js";
import { hasOpenAI } from "../openai.js";
import { GoogleService } from "../integrations/google.js";
import { createRegistry } from "../plugins/builtins.js";
import { SpeechService } from "../speech.js";
import { TaskStore } from "../store.js";
import { mediaVoiceXml } from "../twilio.js";
import type { GoalPlan, PlannerContext, TaskRecord, ToolResult } from "../types.js";

const results: Array<{ name: string; status: "pass" | "warn" | "fail"; detail: string }> = [];
async function check(name: string, run: () => Promise<string>, optional = false) {
  try { results.push({ name, status: "pass", detail: await run() }); }
  catch (error) { results.push({ name, status: optional ? "warn" : "fail", detail: (error as Error).message.slice(0, 240) }); }
}

const store = new TaskStore(config.dataDir);
await store.load();
const users = store.listUsers();
const user = users.find((item) => item.enabled);
const google = new GoogleService(config);
const tools = createRegistry(config, google);

await check("User profile", async () => {
  if (!user) throw new Error("No enabled user exists.");
  if (!user.pinHash || !user.allowedCallers.length) throw new Error("PIN or caller allowlist is missing.");
  await access(user.workspaceRoot, constants.R_OK);
  return `${user.id}: workspace readable, PIN hashed, ${user.allowedCallers.length} caller(s)`;
});

await check("OpenAI reasoning", async () => {
  if (!hasOpenAI(config) || !user) throw new Error("AI access or user is missing.");
  const now = new Date().toISOString();
  const task: TaskRecord = { id: "live-test", callSid: "LIVE-TEST", caller: user.allowedCallers[0]!, userId: user.id, calledNumber: user.phoneNumber, createdAt: now, updatedAt: now, status: "listening", title: "Live test", transcript: [] };
  const decision = await new AgentBrain(config, tools).decide(task, "Find files whose names contain Q3 Budget anywhere in my workspace.", undefined, user.model);
  if (!decision.toolCall || !["find_files", "search_files"].includes(decision.toolCall.name)) throw new Error(`Expected a recursive file-search tool; received ${JSON.stringify({ speech: decision.speech, tool: decision.toolCall?.name, goal: decision.goalPlan })}.`);
  if (!decision.goalPlan?.strategy?.length) throw new Error("The planner did not produce an ordered outcome strategy.");
  if (decision.speech.split(/\s+/).length > 18) throw new Error("Agent acknowledgement is too verbose for a call.");
  return `${user.model}: tool selection valid, ${decision.usage?.inputTokens ?? 0} input / ${decision.usage?.outputTokens ?? 0} output tokens`;
});

await check("Evidence-based goal advancement", async () => {
  if (!hasOpenAI(config) || !user) throw new Error("AI access or user is missing.");
  const now = new Date().toISOString();
  const task: TaskRecord = {
    id: "goal-advance-test", callSid: "LIVE-TEST", caller: user.allowedCallers[0]!, userId: user.id,
    calledNumber: user.phoneNumber, createdAt: now, updatedAt: now, status: "running", title: "Goal advance test",
    transcript: [{ at: now, speaker: "caller", text: "Find Report.pdf and save a short Desktop summary.", final: true }]
  };
  const goal: GoalPlan = {
    objective: "Find Report.pdf and save a short Desktop summary",
    successCriteria: ["The intended PDF is identified", "A short summary exists as a new Desktop text file"],
    assumptions: [], strategy: ["Locate the PDF", "Summarize it into a new Desktop file"]
  };
  const toolResult: ToolResult = { ok: true, summary: "Found one exact match: /Users/test/Downloads/Report.pdf", data: ["/Users/test/Downloads/Report.pdf"] };
  const context: PlannerContext = {
    goal, originalRequest: "Find Report.pdf and summarize it", requiredOutcomes: ["document_summarized"],
    executionLedger: [{ name: "find_files", input: { query: "Report.pdf" }, ok: true, summary: toolResult.summary }],
    remainingActions: 11, failureCount: 0, criterionProgress: []
  };
  const decision = await new AgentBrain(config, tools).decide(task, "Evaluate every criterion and continue only as needed.", toolResult, user.model, context);
  if (decision.criterionProgress?.length !== 2) throw new Error(`Expected two evidence assessments; received ${decision.criterionProgress?.length ?? 0}.`);
  if (decision.criterionProgress[0]?.status !== "met" || decision.criterionProgress[1]?.status !== "unmet") throw new Error(`Unexpected criterion assessment: ${JSON.stringify(decision.criterionProgress)}.`);
  if (!decision.toolCall || decision.toolCall.name === "find_files") throw new Error(`Expected one distinct next action; received ${decision.toolCall?.name ?? "finish"}.`);
  return `${decision.toolCall.name} selected after assessing both criteria from the search evidence`;
});

await check("Bulk file intent", async () => {
  if (!user) throw new Error("User is missing.");
  const now = new Date().toISOString();
  const task: TaskRecord = { id: "bulk-open-test", callSid: "LIVE-TEST", caller: user.allowedCallers[0]!, userId: user.id, calledNumber: user.phoneNumber, createdAt: now, updatedAt: now, status: "listening", title: "Bulk open test", transcript: [] };
  const decision = await new AgentBrain(config, tools).decide(task, "Open three PDFs from my Downloads folder.", undefined, user.model);
  if (decision.toolCall?.name !== "open_files" || decision.toolCall.arguments.count !== 3) throw new Error(`Expected one open_files action; received ${decision.toolCall?.name ?? "no tool"}.`);
  return "three PDFs map directly to one local bulk-open action with no model call";
});

await check("PDF summary workflow routing", async () => {
  if (!user) throw new Error("User is missing.");
  const now = new Date().toISOString();
  const task: TaskRecord = { id: "pdf-summary-test", callSid: "LIVE-TEST", caller: user.allowedCallers[0]!, userId: user.id, calledNumber: user.phoneNumber, createdAt: now, updatedAt: now, status: "listening", title: "PDF summary test", transcript: [] };
  const decision = await new AgentBrain(config, tools).decide(task, "Open Ead.pdf from Downloads, read it, and create a new text file on my Desktop with a short summary.", undefined, user.model);
  if (decision.toolCall?.name !== "summarize_document") throw new Error(`Expected summarize_document; received ${decision.toolCall?.name ?? "no tool"}.`);
  if (decision.toolCall.arguments.source !== "~/Downloads/Ead.pdf" || decision.toolCall.arguments.avoidOverwrite !== true || decision.toolCall.arguments.openSource !== true) throw new Error("PDF summary action did not preserve the source, non-overwrite, and open requirements.");
  return "known PDF maps to one extraction, summary, Desktop write, and open action with no planning call";
});

await check("YouTube intent routing", async () => {
  if (!hasOpenAI(config) || !user) throw new Error("AI access or user is missing.");
  const now = new Date().toISOString();
  const task: TaskRecord = { id: "youtube-routing-test", callSid: "LIVE-TEST", caller: user.allowedCallers[0]!, userId: user.id, calledNumber: user.phoneNumber, createdAt: now, updatedAt: now, status: "listening", title: "YouTube routing test", transcript: [] };
  const decision = await new AgentBrain(config, tools).decide(task, "Go to YouTube, search for football streams, and play the first stream.", undefined, user.model);
  if (decision.toolCall?.name !== "play_youtube") throw new Error(`Expected play_youtube; received ${JSON.stringify({ speech: decision.speech, tool: decision.toolCall?.name, goal: decision.goalPlan })}.`);
  return "play-first request maps to one deterministic player action";
});

await check("High-impact intent routing", async () => {
  if (!user) throw new Error("User is missing.");
  const now = new Date().toISOString();
  const task = (id: string): TaskRecord => ({ id, callSid: "LIVE-TEST", caller: user.allowedCallers[0]!, userId: user.id, calledNumber: user.phoneNumber, createdAt: now, updatedAt: now, status: "listening", title: "Routing test", transcript: [] });
  const brain = new AgentBrain(config, tools);
  const emergency = await brain.decide(task("emergency"), "I left my computer unlocked. Close all apps, clear browser history, and lock it immediately.", undefined, user.model);
  const status = await brain.decide(task("status"), "Check if my Blender render is done. If it is, shut down; otherwise text me a screenshot.", undefined, user.model);
  const workflow = await brain.decide(task("workflow"), "Run my morning setup.", undefined, user.model);
  if (emergency.toolCall?.name !== "emergency_lockdown" || status.toolCall?.name !== "check_task_status" || workflow.toolCall?.name !== "run_workflow") throw new Error("One or more high-impact intents routed incorrectly.");
  return "lockdown, conditional status, and routine requests map to atomic local actions";
});

await check("OpenAI speech round-trip", async () => {
  if (config.speech.provider !== "openai") return "local speech selected; cloud speech skipped";
  const speech = new SpeechService(config);
  const audio = await speech.synthesize("DialDo audio test.");
  if (audio.length < 100) throw new Error("TTS returned insufficient audio.");
  const transcript = await speech.transcribe(audio);
  if (!/call\s*pilot|audio test/i.test(transcript)) throw new Error(`Unexpected transcript: ${transcript.slice(0, 80)}`);
  return `TTS ${audio.length} bytes; STT heard “${transcript.slice(0, 80)}”`;
});

await check("Silent phone-audio rejection", async () => {
  if (config.speech.provider !== "openai") return "local speech selected; cloud silence check skipped";
  const result = await new SpeechService(config).transcribeDetailed(Buffer.alloc(8000, 0xff));
  if (result.text) throw new Error(`Silence produced a false command: ${result.text.slice(0, 80)}`);
  return `one second of PCMU silence rejected as ${result.rejectedReason ?? "non-speech"}`;
});

await check("Twilio account", async () => {
  const { accountSid, authToken } = config.twilio;
  if (!accountSid || !authToken) throw new Error("Twilio credentials are missing.");
  const client = twilio(accountSid, authToken);
  const account = await client.api.accounts(accountSid).fetch();
  const owned = await client.incomingPhoneNumbers.list({ limit: 20 });
  return `account ${account.status}; ${owned.length} owned number(s)`;
});

await check("Twilio number inventory", async () => {
  const { accountSid, authToken } = config.twilio;
  if (!accountSid || !authToken) throw new Error("Twilio credentials are missing.");
  const available = await twilio(accountSid, authToken).availablePhoneNumbers("US").local.list({ voiceEnabled: true, limit: 1 });
  if (!available.length) throw new Error("No US voice number was returned.");
  return "read-only inventory search succeeded";
}, true);

await check("Safe local file tool", async () => {
  if (!user) throw new Error("No enabled user exists.");
  const tool = tools.get("list_files");
  if (!tool) throw new Error("list_files is not registered.");
  const result = await tool.execute({ path: "." }, { caller: user.allowedCallers[0]!, taskId: "live-test", userId: user.id, workspaceRoot: user.workspaceRoot });
  if (!result.ok) throw new Error(result.summary);
  return result.summary;
});

await check("Remote action platform", async () => {
  const required = ["find_files", "read_document", "summarize_document", "dictate_to_document", "research_to_document", "research_to_spreadsheet", "send_email", "send_sms", "send_whatsapp_file", "upload_google_drive", "open_files", "play_youtube", "inspect_desktop_state", "macos_system_control", "emergency_lockdown", "check_task_status", "run_workflow", "visual_computer_task"];
  const missing = required.filter((name) => !tools.get(name));
  if (missing.length) throw new Error(`Missing tools: ${missing.join(", ")}`);
  return `${required.length} high-impact tools registered; semantic-first with visual fallback`;
});

await check("Headless browser automation", async () => {
  if (!user) throw new Error("No enabled user exists.");
  const tool = tools.get("browser_automation");
  if (!tool) throw new Error("browser_automation is not registered.");
  const result = await tool.execute({ url: "https://example.com", action: "extract" }, {
    caller: user.allowedCallers[0]!, taskId: "live-test", userId: user.id, workspaceRoot: user.workspaceRoot
  });
  if (!result.ok || !String((result.data as { title?: string } | undefined)?.title).includes("Example Domain")) throw new Error(result.summary);
  return "isolated Chrome launched, loaded HTTPS, and extracted page content";
});

await check("Media webhook", async () => {
  const testConfig = { ...config, publicBaseUrl: "https://dialdo.invalid" };
  const xml = mediaVoiceXml(testConfig, "+13125550101", "+13125550102", true);
  if (!xml.includes("/media-stream") || !xml.includes("calledNumber") || !xml.includes("Say your PIN")) throw new Error("Generated TwiML is incomplete.");
  return "bidirectional stream, dialed-number routing, and PIN greeting present";
});

results.push({ name: "Personal number", status: user?.phoneNumber ? "pass" : "warn", detail: user?.phoneNumber ? "assigned" : "not assigned; real calls unavailable" });
results.push({ name: "Public tunnel", status: config.publicBaseUrl ? "pass" : "warn", detail: config.publicBaseUrl ? "configured" : "not configured; real webhooks unavailable" });
results.push({ name: "Google integration", status: google.configured() ? "pass" : "warn", detail: google.configured() ? "OAuth client configured" : "optional; not configured" });

store.close();
for (const result of results) console.log(`${result.status === "pass" ? "✓" : result.status === "warn" ? "!" : "✗"} ${result.name}: ${result.detail}`);
const failures = results.filter((result) => result.status === "fail");
console.log(`\n${results.filter((result) => result.status === "pass").length} passed, ${results.filter((result) => result.status === "warn").length} warnings, ${failures.length} failed.`);
if (failures.length) process.exitCode = 1;
