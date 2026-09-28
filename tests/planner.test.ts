import { describe, expect, it } from "vitest";
import { AgentBrain, wantsFirstYoutubeResult } from "../src/agent.js";
import { conciseSpeech, parseApplicationDownloadRequest, parseBulkOpenRequest, parseConditionalStatusCheck, parseEmergencyLockdown, parseFileSearchRequest, parseGoalAdvance, parseGoalDefinition, parseNetflixPlayRequest, parsePdfSummaryRequest, parseWhatsAppFileRequest, parseWorkflowRequest, parseYoutubePlayRequest, selectRelevantTools } from "../src/agent.js";
import { actionFingerprint, describeAction, initialPlanningModel } from "../src/orchestrator.js";
import { config } from "../src/config.js";
import { responseText } from "../src/openai.js";
import { ToolRegistry } from "../src/plugins/registry.js";
import { visualActionFingerprint } from "../src/plugins/visual-computer.js";
import { reasoningEffort } from "../src/models.js";
import type { TaskRecord } from "../src/types.js";
import type { ToolDefinition } from "../src/types.js";

describe("planner loop safety", () => {
  it("sends only relevant capabilities to common planning requests", () => {
    const names = ["open_application", "open_web_page", "find_files", "inspect_desktop_state", "run_workflow", "summarize_document", "read_document", "send_email", "create_calendar_event", "play_youtube", "macos_system_control", "visual_computer_task"];
    const tools = names.map((name) => ({ name, description: name, risk: "read", inputSchema: {}, execute: async () => ({ ok: true, summary: "done" }) })) as ToolDefinition[];
    const selected = selectRelevantTools(tools, "Find the Q3 PDF, summarize it, and email the result to my boss").map((tool) => tool.name);
    expect(selected).toContain("summarize_document"); expect(selected).toContain("send_email");
    expect(selected).not.toContain("play_youtube"); expect(selected).not.toContain("macos_system_control");
    expect(selectRelevantTools(tools, "Handle that for me")).toHaveLength(tools.length);
  });
  it("recognizes requests to play the first YouTube result", () => {
    expect(wantsFirstYoutubeResult("Go to YouTube, search for football streams, and play the first stream")).toBe(true);
    expect(parseYoutubePlayRequest("Go to YouTube, search for football streams, and play the first stream")).toBe("football streams");
    expect(wantsFirstYoutubeResult("Search YouTube for football streams")).toBe(false);
  });
  it("routes an official Discord download without fragile browser clicks", () => {
    expect(parseApplicationDownloadRequest("Open Chrome, go to Discord, download Discord for Mac, and just keep it")).toBe("Discord");
    expect(parseApplicationDownloadRequest("Open Discord")).toBeUndefined();
    expect(describeAction("download_application_installer", { application: "Discord" })).toContain("official Discord Mac installer");
  });
  it("routes a WhatsApp attachment as one verified semantic action", () => {
    expect(parseWhatsAppFileRequest("Open WhatsApp and send Ead.pdf from my Downloads folder to Manan")).toEqual({ contact: "Manan", file: "Ead.pdf", folder: "~/Downloads" });
    expect(parseWhatsAppFileRequest("Send the newest PDF from Downloads to the contact on WhatsApp")).toBeUndefined();
    expect(describeAction("send_whatsapp_file", { contact: "Manan", file: "Ead.pdf" })).toContain("to Manan");
  });
  it("routes Netflix playback with a safe profile default and a direct search page", () => {
    const request = parseNetflixPlayRequest("Open a Chrome tab, open Netflix, search for India's Got Talent, and play the latest episode");
    expect(request).toMatchObject({ application: "Google Chrome", maxSteps: 12 });
    expect(request?.startUrl).toBe("https://www.netflix.com/search?q=India's%20Got%20Talent");
    expect(request?.goal).toContain("first visible non-Kids profile");
    expect(request?.goal).toContain("highest-numbered");
    expect(parseNetflixPlayRequest("Open Netflix")).toBeUndefined();
    expect(parseNetflixPlayRequest("Open Netflix. Search for India's Got Talent. And play the latest episode.")?.startUrl).toBe("https://www.netflix.com/search?q=India's%20Got%20Talent");
  });
  it("combines fragmented caller turns before routing a Netflix task", async () => {
    const tools = new ToolRegistry();
    tools.register({ name: "visual_computer_task", description: "test", risk: "dangerous", inputSchema: { type: "object" }, execute: async () => ({ ok: true, summary: "done" }) });
    const brain = new AgentBrain({ ...config, controlPlane: { url: undefined, deviceId: undefined, deviceToken: undefined }, openai: { ...config.openai, apiKey: undefined } }, tools);
    const now = new Date().toISOString();
    const task: TaskRecord = {
      id: "fragmented", callSid: "call", caller: "+1", createdAt: now, updatedAt: now, status: "listening", title: "test",
      transcript: [
        { at: now, speaker: "caller", text: "Open a new Chrome tab and go to Netflix", final: true },
        { at: now, speaker: "caller", text: "Search for India's Got Talent and play the latest episode", final: true }
      ]
    };
    const decision = await brain.decide(task, "India's Got Talent");
    expect(decision.toolCall?.name).toBe("visual_computer_task");
    expect(decision.toolCall?.arguments.startUrl).toBe("https://www.netflix.com/search?q=India's%20Got%20Talent");
  });
  it("uses Astra for complex requests and preserves the economy model for quick requests", () => {
    expect(initialPlanningModel("Open Chrome and then search Netflix and play the newest episode", "gpt-5.6-luna", config)).toBe("gpt-6-astra");
    expect(initialPlanningModel("Open Chrome", "gpt-5.6-luna", config)).toBe("gpt-5.6-luna");
    expect(initialPlanningModel("Open Chrome", "gpt-5.6-terra", config)).toBe("gpt-5.6-terra");
  });
  it("uses low reasoning on live tasks and medium only for recovery", () => {
    expect(reasoningEffort("gpt-5.6-terra", "plan")).toBe("low");
    expect(reasoningEffort("gpt-5.6-terra", "advance")).toBe("low");
    expect(reasoningEffort("gpt-5.6-terra", "recovery")).toBe("medium");
    expect(reasoningEffort("gpt-5.6-terra", "verify")).toBe("none");
    expect(reasoningEffort("gpt-6-astra", "plan")).toBe("low");
    expect(reasoningEffort("gpt-6-astra", "recovery")).toBe("medium");
  });
  it("treats reworded YouTube searches as the same action", () => {
    const first = actionFingerprint({ name: "web_search", input: { service: "youtube", query: "YouTube football streams live" } });
    const repeated = actionFingerprint({ name: "web_search", input: { service: "youtube", query: "football streams site:youtube.com" } });
    expect(first).toBe(repeated);
  });
  it("makes side effects clear without exposing tool names", () => {
    expect(describeAction("send_email", { to: "boss@example.com" })).toBe("send an email to boss@example.com");
    expect(describeAction("play_youtube", { query: "football streams" })).toContain("first YouTube result");
  });
  it("caps spoken replies and removes markdown", () => {
    const speech = conciseSpeech("**Done.** " + Array.from({ length: 40 }, (_, index) => `word${index}`).join(" "));
    expect(speech).not.toContain("*"); expect(speech.split(" ").length).toBeLessThanOrEqual(22);
  });
  it("routes bulk PDF requests without guessing filenames", () => {
    expect(parseBulkOpenRequest("Open three PDFs from my Downloads folder")).toEqual({ folder: "~/Downloads", extension: "pdf", count: 3, sort: "newest" });
    expect(parseBulkOpenRequest("Open the first 3 PDF files on the desktop")).toEqual({ folder: "~/Desktop", extension: "pdf", count: 3, sort: "name" });
    expect(parseBulkOpenRequest("Open three PDFs from Downloads and summarize them")).toBeUndefined();
  });
  it("routes a known PDF summary as one non-overwriting semantic action", () => {
    expect(parsePdfSummaryRequest("Open Ead.pdf from Downloads, read it, and create a new text file on my Desktop with a short summary")).toEqual({
      source: "~/Downloads/Ead.pdf", fileType: "pdf", style: "short", avoidOverwrite: true, openSource: true, openOutput: false
    });
    expect(parsePdfSummaryRequest("Read the newest PDF in Downloads and save a three bullet summary as a text file on Desktop")).toMatchObject({
      source: "~/Downloads", fileType: "pdf", style: "three_bullets", avoidOverwrite: true
    });
    expect(parsePdfSummaryRequest("Open a PDF and create a Desktop summary")).toBeUndefined();
  });
  it("routes urgent compound actions atomically", () => {
    expect(parseEmergencyLockdown("I left my computer unlocked. Close all apps, clear browser history, and lock it immediately.")).toBe(true);
    expect(parseEmergencyLockdown("Lock the screen")).toBe(false);
    expect(parseConditionalStatusCheck("Check if my Blender render is finished. If it is, shut down; otherwise text me a screenshot.")).toMatchObject({ application: "Blender", ifComplete: "shutdown" });
    expect(parseConditionalStatusCheck("Check my render status")).toBeUndefined();
  });
  it("recognizes natural workflow aliases", () => {
    expect(parseWorkflowRequest("Run my morning setup")).toBe("morning_setup");
    expect(parseWorkflowRequest("Time to relax")).toBe("evening_mode");
  });
  it("routes a standalone file-name search directly but preserves compound workflows for planning", () => {
    expect(parseFileSearchRequest("Find files whose names contain Q3 Budget anywhere in my workspace")).toEqual({ query: "Q3 Budget", path: ".", type: "file" });
    expect(parseFileSearchRequest("Locate Ead.pdf in Downloads")).toEqual({ query: "Ead.pdf", path: "~/Downloads", type: "file" });
    expect(parseFileSearchRequest("Find Q3 Pitch and email it to me")).toBeUndefined();
  });
  it("reads generated text from raw Responses API message content", () => {
    expect(responseText({ output: [{ type: "message", content: [{ type: "output_text", text: "finished" }] }] })).toBe("finished");
  });
  it("turns an inferred outcome into an observable plan and a valid first action", () => {
    const tools = new ToolRegistry();
    tools.register({ name: "inspect", description: "test", risk: "read", inputSchema: { type: "object" }, execute: async () => ({ ok: true, summary: "inspected" }) });
    const decision = parseGoalDefinition({
      objective: "Find the current report and deliver a short summary",
      successCriteria: ["The intended report is identified", "A short summary is delivered"],
      assumptions: ["Use the newest unambiguous report"],
      strategy: ["Locate the report", "Summarize and deliver it"], clarification: null,
      firstAction: { name: "inspect", argumentsJson: "{\"folder\":\"Downloads\"}" }
    }, tools);
    expect(decision.goalPlan?.successCriteria).toHaveLength(2);
    expect(decision.goalPlan?.strategy).toEqual(["Locate the report", "Summarize and deliver it"]);
    expect(decision.toolCall).toEqual({ name: "inspect", arguments: { folder: "Downloads" } });
  });
  it("turns evidence-based criterion assessments into one distinct next action", () => {
    const tools = new ToolRegistry();
    tools.register({ name: "recover", description: "test", risk: "read", inputSchema: { type: "object" }, execute: async () => ({ ok: true, summary: "recovered" }) });
    const decision = parseGoalAdvance({
      assessments: [
        { criterion: "The source is identified", status: "met", evidence: "Search returned /Downloads/Report.pdf" },
        { criterion: "A summary is saved", status: "unmet", evidence: "No output file exists yet" }
      ],
      done: false,
      speech: "I found it and am creating the summary.",
      nextAction: { name: "recover", argumentsJson: "{\"path\":\"/Downloads/Report.pdf\"}" }
    }, tools);
    expect(decision.done).toBe(false);
    expect(decision.criterionProgress?.map((item) => item.status)).toEqual(["met", "unmet"]);
    expect(decision.toolCall).toEqual({ name: "recover", arguments: { path: "/Downloads/Report.pdf" } });
  });
  it("normalizes nearby visual clicks for loop detection while preserving distinct targets", () => {
    const first = visualActionFingerprint({ action: "click", x: 501, y: 399, text: null, key: null, modifiers: null });
    const nearby = visualActionFingerprint({ action: "click", x: 504, y: 405, text: null, key: null, modifiers: null });
    const distinct = visualActionFingerprint({ action: "click", x: 700, y: 405, text: null, key: null, modifiers: null });
    expect(first).toBe(nearby); expect(distinct).not.toBe(first);
  });
});
