import { averageAmplitude } from "./audio.js";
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
  private readonly maxChunks = 1500;
  private readonly preRollChunks = 15;
  private readonly speechStartMs = 160;
  private readonly speechStopSilenceMs = 850;
  private readonly interruptStartMs = 240;

  constructor(private ws: { readyState: number; send(data: string): void }, private store: TaskStore, private orchestrator: Orchestrator, private speech: SpeechService) {}

  async onMessage(message: Record<string, unknown>) {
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
    if (voiced) { this.voicedMs += 20; this.silenceMs = 0; }
    else this.silenceMs += 20;
    if ((this.voicedMs >= 200 && this.silenceMs >= this.speechStopSilenceMs) || this.chunks.length >= this.maxChunks) await this.flush();
  }

  private async flush() {
    if (this.busy) { this.queued = true; return; }
    this.busy = true;
    const audio = Buffer.concat(this.chunks);
    this.chunks = []; this.preRoll = []; this.utteranceActive = false; this.candidateVoicedMs = 0;
    this.voicedMs = 0; this.silenceMs = 0; this.interruptVoicedMs = 0;
    try {
      const task = this.store.get(this.taskId);
      if (!task) return;
      const previousText = [...task.transcript].reverse().find((line) => line.speaker === "caller" && line.text !== "[PIN REDACTED]")?.text;
      const transcript = await this.speech.transcribe(audio, { previousText, pinMode: task.status === "authenticating" });
      if (!transcript) {
        logger.info({ taskId: this.taskId, audioMs: Math.round(audio.length / 8) }, "phone utterance rejected as empty or unreliable");
        await this.play(await this.speech.synthesize("I didn't catch that. Please say it once more."));
        return;
      }
      const reply = await this.orchestrator.handle(task, transcript, async (progress) => this.play(await this.speech.synthesize(progress)));
      await this.play(await this.speech.synthesize(reply));
    } catch (error) {
      logger.error({ err: error, taskId: this.taskId }, "media turn failed");
      await this.play(await this.speech.synthesize("Sorry, that failed. Please try again."));
    } finally {
      this.busy = false;
      if (this.queued && this.chunks.length) { this.queued = false; await this.flush(); }
    }
  }

  private async play(audio: Buffer) {
    this.speaking = true;
    let interrupted = false;
    for (let offset = 0; offset < audio.length && this.ws.readyState === 1; offset += 160) {
      const payload = audio.subarray(offset, offset + 160).toString("base64");
      this.ws.send(JSON.stringify({ event: "media", streamSid: this.streamSid, media: { payload } }));
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (!this.speaking) { interrupted = true; break; }
    }
    if (this.speaking) this.ws.send(JSON.stringify({ event: "mark", streamSid: this.streamSid, mark: { name: `reply-${Date.now()}` } }));
    this.speaking = false;
    if (!interrupted && !this.utteranceActive) {
      this.preRoll = [];
      this.candidateVoicedMs = 0;
      this.interruptVoicedMs = 0;
    }
  }
}
