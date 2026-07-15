import { describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { MediaSession } from "../src/media-session.js";
import { conversationRelayResponse, shouldEndCall } from "../src/call-lifecycle.js";
import { VirtualMediaSocket } from "../src/device-relay.js";
import type { Orchestrator } from "../src/orchestrator.js";
import type { SpeechService } from "../src/speech.js";
import type { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

describe("MediaSession barge-in", () => {
  it("classifies every terminal outcome and emits a ConversationRelay end event", () => {
    for (const status of ["completed", "failed", "denied"] as const) expect(shouldEndCall({ status })).toBe(true);
    for (const status of ["authenticating", "listening", "awaiting_confirmation", "running"] as const) expect(shouldEndCall({ status })).toBe(false);
    const terminal = conversationRelayResponse({ status: "completed" }, "Done. Playback started.");
    expect(terminal).toMatchObject({ type: "end" }); expect(JSON.parse(String((terminal as { handoffData: string }).handoffData))).toMatchObject({ reasonCode: "task-completed", speech: "Done. Playback started." });
    expect(conversationRelayResponse({ status: "listening" }, "What do you need?")).toMatchObject({ type: "text", last: true });
  });

  it("forwards a managed call-end signal exactly once to the gateway", () => {
    const sent: Array<Record<string, unknown>> = [];
    const relay = { readyState: 1, send: (value: string) => sent.push(JSON.parse(value) as Record<string, unknown>) } as unknown as WebSocket;
    const socket = new VirtualMediaSocket(relay, "call-123");
    socket.close(1000, "Task completed"); socket.close(1000, "duplicate");
    expect(sent).toEqual([{ type: "call_end", callId: "call-123", code: 1000, reason: "Task completed" }]);
  });

  it("ignores a brief noise spike and interrupts after sustained speech", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const ws = { readyState: 1, send: (value: string) => sent.push(JSON.parse(value) as Record<string, unknown>) } as unknown as WebSocket;
    const now = new Date().toISOString();
    const task: TaskRecord = { id: "task", callSid: "call", caller: "+13125550101", createdAt: now, updatedAt: now, status: "listening", title: "test", transcript: [] };
    const orchestrator = { start: async () => task, handle: async () => "done" } as unknown as Orchestrator;
    const speech = { transcribe: async () => "", synthesize: async () => Buffer.alloc(0) } as unknown as SpeechService;
    const store = { get: () => task } as unknown as TaskStore;
    const session = new MediaSession(ws, store, orchestrator, speech);
    await session.onMessage({ event: "start", streamSid: "stream", start: { callSid: "call", customParameters: {} } });
    (session as unknown as { speaking: boolean }).speaking = true;
    const frame = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0).toString("base64") } };
    await session.onMessage(frame); expect(sent.some((message) => message.event === "clear")).toBe(false);
    for (let index = 0; index < 11; index += 1) await session.onMessage(frame);
    expect(sent.filter((message) => message.event === "clear")).toHaveLength(1);
  });

  it("keeps pre-roll audio so the beginning of a phone command is not clipped", async () => {
    const sent: Array<Record<string, unknown>> = []; let capturedBytes = 0; const handled: string[] = [];
    const ws = { readyState: 1, send: (value: string) => sent.push(JSON.parse(value) as Record<string, unknown>) } as unknown as WebSocket;
    const now = new Date().toISOString();
    const task: TaskRecord = { id: "task", callSid: "call", caller: "+13125550101", createdAt: now, updatedAt: now, status: "listening", title: "test", transcript: [] };
    const orchestrator = { start: async () => task, handle: async (_task: TaskRecord, text: string) => { handled.push(text); return "done"; } } as unknown as Orchestrator;
    const speech = {
      transcribe: async (audio: Buffer) => { capturedBytes = audio.length; return "Open Chrome"; },
      synthesize: async () => Buffer.alloc(0)
    } as unknown as SpeechService;
    const store = { get: () => task } as unknown as TaskStore;
    const session = new MediaSession(ws, store, orchestrator, speech);
    await session.onMessage({ event: "start", streamSid: "stream", start: { callSid: "call", customParameters: {} } });
    const silence = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0xff).toString("base64") } };
    const speechFrame = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0).toString("base64") } };
    for (let index = 0; index < 15; index += 1) await session.onMessage(silence);
    for (let index = 0; index < 10; index += 1) await session.onMessage(speechFrame);
    for (let index = 0; index < 43; index += 1) await session.onMessage(silence);
    expect(capturedBytes).toBeGreaterThanOrEqual(48 * 160);
    expect(handled).toEqual(["Open Chrome"]);
  });

  it("uses confirmation-specific transcription hints without echoing the prior command", async () => {
    const sent: Array<Record<string, unknown>> = []; let hints: Record<string, unknown> | undefined;
    const ws = { readyState: 1, send: (value: string) => sent.push(JSON.parse(value) as Record<string, unknown>) } as unknown as WebSocket;
    const now = new Date().toISOString();
    const task: TaskRecord = { id: "task", callSid: "call", caller: "+13125550101", createdAt: now, updatedAt: now, status: "awaiting_confirmation", title: "test", transcript: [{ at: now, speaker: "caller", text: "India's Got Talent", final: true }] };
    const orchestrator = { start: async () => task, handle: async () => "On it." } as unknown as Orchestrator;
    const speech = { transcribe: async (_audio: Buffer, value: Record<string, unknown>) => { hints = value; return "Confirm"; }, synthesize: async () => Buffer.alloc(0) } as unknown as SpeechService;
    const store = { get: () => task } as unknown as TaskStore;
    const session = new MediaSession(ws, store, orchestrator, speech);
    await session.onMessage({ event: "start", streamSid: "stream", start: { callSid: "call", customParameters: {} } });
    const silence = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0xff).toString("base64") } };
    const speechFrame = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0).toString("base64") } };
    for (let index = 0; index < 10; index += 1) await session.onMessage(speechFrame);
    for (let index = 0; index < 19; index += 1) await session.onMessage(silence);
    expect(hints).toMatchObject({ confirmationMode: true, pinMode: false }); expect(hints?.previousText).toBeUndefined();
  });

  it("waits for final audio playback and closes the call immediately after completion", async () => {
    const sent: Array<Record<string, unknown>> = []; const closed: Array<{ code?: number; reason?: string }> = [];
    const now = new Date().toISOString();
    const task: TaskRecord = { id: "task", callSid: "call", caller: "+13125550101", createdAt: now, updatedAt: now, status: "listening", title: "test", transcript: [] };
    let session!: MediaSession;
    const ws = {
      readyState: 1,
      send: (value: string) => {
        const message = JSON.parse(value) as Record<string, unknown>; sent.push(message);
        if (message.event === "mark") queueMicrotask(() => { void session.onMessage({ event: "mark", mark: message.mark }); });
      },
      close: (code?: number, reason?: string) => { closed.push({ code, reason }); }
    } as unknown as WebSocket;
    const orchestrator = { start: async () => task, handle: async () => { task.status = "completed"; return "Done. Playback started."; } } as unknown as Orchestrator;
    const speech = { transcribe: async () => "play it", synthesize: async () => Buffer.alloc(320) } as unknown as SpeechService;
    const store = { get: () => task } as unknown as TaskStore;
    session = new MediaSession(ws, store, orchestrator, speech);
    await session.onMessage({ event: "start", streamSid: "stream", start: { callSid: "call", customParameters: {} } });
    const silence = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0xff).toString("base64") } };
    const speechFrame = { event: "media", media: { track: "inbound", payload: Buffer.alloc(160, 0).toString("base64") } };
    for (let index = 0; index < 10; index += 1) await session.onMessage(speechFrame);
    for (let index = 0; index < 43; index += 1) await session.onMessage(silence);
    expect(sent.some((message) => message.event === "mark")).toBe(true);
    expect(closed).toEqual([{ code: 1000, reason: "Task completed" }]);
  });
});
