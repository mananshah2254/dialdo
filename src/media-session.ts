import { averageAmplitude } from "./audio.js";
import { shouldEndCall } from "./call-lifecycle.js";
import { logger } from "./logger.js";
import type { Orchestrator } from "./orchestrator.js";
import type { SpeechService } from "./speech.js";
import type { TaskStore } from "./store.js";

export class MediaSession {
  private streamSid = "";
  private taskId = "";
  private chunks: Buffer[] = [];
  private preRoll: Buffer[] = [];
  private utteranceActive = false;
  private candidateVoicedMs = 0;
  private voicedMs = 0;
  private silenceMs = 0;
  private noiseFloor = 80;
  private busy = false;
  private speaking = false;
  private queued = false;
  private interruptVoicedMs = 0;
  private unclearTurns = 0;
  private maxDurationReached = false;
  private ended = false;
  private pendingMark?: { name: string; resolve: () => void; timer: NodeJS.Timeout };
  private readonly maxChunks = 1500;
  private readonly preRollChunks = 18;
  private readonly speechStartMs = 100;
  // Phone callers pause between words more than a microphone user. Waiting a
  // little longer prevents clipped commands while remaining responsive.
  private readonly speechStopSilenceMs = 700;
  private readonly confirmationStopSilenceMs = 320;
  private readonly interruptStartMs = 180;

  constructor(private ws: { readyState: number; send(data: string): void; close?(code?: number, reason?: string): void }, private store: TaskStore, private orchestrator: Orchestrator, private speech: SpeechService) {}

  async onMessage(message: Record<string, unknown>) {
    if (message.event === "mark") {
      const name = String((message.mark as { name?: string } | undefined)?.name ?? "");
      if (this.pendingMark?.name === name) {
        clearTimeout(this.pendingMark.timer); const resolve = this.pendingMark.resolve; this.pendingMark = undefined; resolve();
      }
      return;
    }
    if (message.event === "stop") { this.endCall("Twilio ended the stream", false); return; }
    if (this.ended) return;
    if (message.event === "start") {
      const start = message.start as { streamSid?: string; callSid?: string; customParameters?: Record<string, string> };
      this.streamSid = String(message.streamSid ?? start.streamSid ?? "");
      const caller = start.customParameters?.caller ?? "unknown";
      const calledNumber = start.customParameters?.calledNumber ?? "";
      const task = await this.orchestrator.start(String(start.callSid ?? `MEDIA-${Date.now()}`), caller, calledNumber);
      this.taskId = task.id;
      return;
    }
    if (message.event !== "media" || !this.taskId) return;
    const media = message.media as { payload?: string; track?: string };
    if (media.track && !["inbound", "inbound_track"].includes(media.track)) return;
    const chunk = Buffer.from(media.payload ?? "", "base64");
    if (!chunk.length) return;
    const amplitude = averageAmplitude(chunk);
    const threshold = Math.max(350, Math.min(2400, this.noiseFloor * 3.2));
    const voiced = amplitude > threshold;
    const interruptVoiced = amplitude > Math.max(650, threshold * 1.35);

    if (!this.utteranceActive) {
      this.preRoll.push(chunk);
      if (this.preRoll.length > this.preRollChunks) this.preRoll.shift();
    }
    if (!this.utteranceActive && !this.speaking && !voiced) this.noiseFloor = this.noiseFloor * 0.97 + amplitude * 0.03;

    if (this.speaking) {
      this.interruptVoicedMs = interruptVoiced ? this.interruptVoicedMs + 20 : 0;
      if (this.interruptVoicedMs >= this.interruptStartMs) {
        this.ws.send(JSON.stringify({ event: "clear", streamSid: this.streamSid }));
        this.speaking = false;
        this.utteranceActive = true;
        this.chunks = [...this.preRoll];
        this.preRoll = [];
        this.voicedMs = this.interruptVoicedMs;
        this.silenceMs = 0;
        this.candidateVoicedMs = 0;
        this.interruptVoicedMs = 0;
      }
      return;
    }

    if (!this.utteranceActive) {
      this.candidateVoicedMs = voiced ? this.candidateVoicedMs + 20 : 0;
      if (this.candidateVoicedMs >= this.speechStartMs) {
        this.utteranceActive = true;
        this.chunks = [...this.preRoll];
        this.preRoll = [];
        this.voicedMs = this.candidateVoicedMs;
        this.silenceMs = 0;
        this.candidateVoicedMs = 0;
      }
      return;
    }

    if (this.chunks.length < this.maxChunks) this.chunks.push(chunk);
    if (this.chunks.length >= this.maxChunks) this.maxDurationReached = true;
    if (voiced) { this.voicedMs += 20; this.silenceMs = 0; }
    else this.silenceMs += 20;
    const task = this.store.get(this.taskId);
    const stopSilenceMs = task?.status === "awaiting_confirmation" ? this.confirmationStopSilenceMs : this.speechStopSilenceMs;
    if ((this.voicedMs >= 200 && this.silenceMs >= stopSilenceMs) || this.chunks.length >= this.maxChunks) await this.flush();
  }

  private async flush() {
    if (this.busy) { this.queued = true; return; }
    this.busy = true;
    const audio = Buffer.concat(this.chunks);
    const truncated = this.maxDurationReached;
    this.chunks = []; this.preRoll = []; this.utteranceActive = false; this.candidateVoicedMs = 0;
    this.voicedMs = 0; this.silenceMs = 0; this.interruptVoicedMs = 0; this.maxDurationReached = false;
    try {
      const task = this.store.get(this.taskId);
      if (!task) return;
      const previousText = [...task.transcript].reverse().find((line) => line.speaker === "caller" && line.text !== "[PIN REDACTED]")?.text;
      if (truncated) {
        this.unclearTurns += 1;
        await this.play(await this.speech.synthesize("That request was too long to capture safely. Please say it in shorter sentences."));
        if (this.unclearTurns >= 3) this.endCall("Repeatedly truncated audio");
        return;
      }
      const detailed = (this.speech as SpeechService & { transcribeDetailed?: (audio: Buffer, hints: Record<string, boolean | string | undefined>) => Promise<{ text: string; rejectedReason?: string }> }).transcribeDetailed;
      const transcriptResult = typeof detailed === "function"
        ? await detailed.call(this.speech, audio, {
          previousText: task.status === "awaiting_confirmation" ? undefined : previousText,
          pinMode: task.status === "authenticating",
          confirmationMode: task.status === "awaiting_confirmation"
        })
        : { text: await this.speech.transcribe(audio, {
        previousText: task.status === "awaiting_confirmation" ? undefined : previousText,
        pinMode: task.status === "authenticating",
        confirmationMode: task.status === "awaiting_confirmation"
      }) };
      const transcript = transcriptResult.text;
      if (!transcript) {
        this.unclearTurns += 1;
        logger.info({ taskId: this.taskId, audioMs: Math.round(audio.length / 8), rejectedReason: transcriptResult.rejectedReason }, "phone utterance rejected as empty or unreliable");
        if (this.unclearTurns >= 3) {
          await this.play(await this.speech.synthesize("I still can't hear that clearly. Please call again from a quieter place."), true);
          this.endCall("Repeatedly unclear audio");
          return;
        }
        await this.play(await this.speech.synthesize("I didn't catch that. Please say it once more."));
        return;
      }
      this.unclearTurns = 0;
      const reply = await this.orchestrator.handle(task, transcript, async (progress) => this.play(await this.speech.synthesize(progress)));
      const terminal = shouldEndCall(task);
      await this.play(await this.speech.synthesize(reply), terminal);
      if (terminal) this.endCall(`Task ${task.status}`);
    } catch (error) {
      logger.error({ err: error, taskId: this.taskId }, "media turn failed");
      try { await this.play(await this.speech.synthesize("Sorry, that failed."), true); }
      finally { this.endCall("Task failed"); }
    } finally {
      this.busy = false;
      if (!this.ended && this.queued && this.chunks.length) { this.queued = false; await this.flush(); }
    }
  }

  private async play(audio: Buffer, waitForPlayback = false) {
    this.speaking = true;
    let interrupted = false;
    for (let offset = 0; offset < audio.length && this.ws.readyState === 1; offset += 160) {
      const payload = audio.subarray(offset, offset + 160).toString("base64");
      this.ws.send(JSON.stringify({ event: "media", streamSid: this.streamSid, media: { payload } }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (!this.speaking) { interrupted = true; break; }
    }
    let playbackFinished: Promise<void> | undefined;
    if (this.speaking) {
      const markName = `reply-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      if (waitForPlayback) playbackFinished = new Promise<void>((resolve) => {
        const timer = setTimeout(() => { if (this.pendingMark?.name === markName) this.pendingMark = undefined; resolve(); }, 2_000);
        this.pendingMark = { name: markName, resolve, timer };
      });
      this.ws.send(JSON.stringify({ event: "mark", streamSid: this.streamSid, mark: { name: markName } }));
    }
    this.speaking = false;
    if (!interrupted && !this.utteranceActive) {
      this.preRoll = [];
      this.candidateVoicedMs = 0;
      this.interruptVoicedMs = 0;
    }
    if (playbackFinished) await playbackFinished;
  }

  private endCall(reason: string, closeSocket = true) {
    if (this.ended) return;
    this.ended = true; this.queued = false; this.chunks = []; this.preRoll = [];
    if (this.pendingMark) { clearTimeout(this.pendingMark.timer); this.pendingMark.resolve(); this.pendingMark = undefined; }
    if (closeSocket && this.ws.readyState === 1) this.ws.close?.(1000, reason.slice(0, 120));
  }
}
