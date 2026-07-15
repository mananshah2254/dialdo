import { describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { MediaSession } from "../src/media-session.js";
import type { Orchestrator } from "../src/orchestrator.js";
import type { SpeechService } from "../src/speech.js";
import type { TaskStore } from "../src/store.js";
import type { TaskRecord } from "../src/types.js";

describe("MediaSession barge-in", () => {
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
    expect(capturedBytes).toBeGreaterThanOrEqual(58 * 160);
    expect(handled).toEqual(["Open Chrome"]);
  });
});
