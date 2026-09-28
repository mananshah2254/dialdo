import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "./config.js";
import { averageAmplitude, mulawToPcm, pcm16Wav, pcmFromBuffer, pcmToMulaw, resamplePcm } from "./audio.js";
import { logger } from "./logger.js";
import { hasOpenAI, openAIEndpoint, openAIHeaders } from "./openai.js";

export type TranscriptionHints = { previousText?: string; pinMode?: boolean; confirmationMode?: boolean };
export type TranscriptionResult = { text: string; confidence?: number; rejectedReason?: string };

const TRANSCRIPTION_VOCABULARY = "DialDo, macOS, Chrome, Safari, YouTube, Downloads, Desktop, Documents, PDF, DOCX, XLSX, PowerPoint, Twilio, Google Drive, Gmail, Calendar, Slack, Spotify, Netflix, WhatsApp, and Discord";
const UNCERTAINTY_MARKER = /\[(?:inaudible|unintelligible|unclear|noise|music|silence)\]|\b(?:inaudible|unintelligible|unclear)\b/i;

function normalizedText(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function transcriptionPrompt(hints: TranscriptionHints) {
  if (hints.pinMode) return "A short authentication PIN spoken as individual English digits. Preserve every digit exactly.";
  if (hints.confirmationMode) return "The caller is answering a confirmation question. Likely answers include confirm, yes, yeah, okay, proceed, go ahead, do it, cancel, no, stop, or a brief repetition of the requested title. Transcribe only what is actually spoken and preserve negation exactly.";
  const previous = String(hints.previousText ?? "").replace(/\s+/g, " ").trim().slice(-300);
  return `${previous ? `Previous caller command: ${previous}. ` : ""}Vocabulary: ${TRANSCRIPTION_VOCABULARY}. Preserve filenames, names, numbers, negation, and natural punctuation.`;
}

export function transcriptionModelForHints(config: AppConfig, hints: TranscriptionHints) {
  return hints.pinMode || hints.confirmationMode ? config.openai.fastTranscribeModel : config.openai.transcribeModel;
}

export function cleanTranscription(text: string, prompt = "", confidence?: number, previousText = ""): TranscriptionResult {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  const normalized = normalizedText(clean);
  const normalizedPrompt = normalizedText(prompt);
  const normalizedPrevious = normalizedText(previousText);
  if (!normalized) return { text: "", confidence, rejectedReason: "empty" };
  if (UNCERTAINTY_MARKER.test(clean)) return { text: "", confidence, rejectedReason: "uncertain_audio" };
  if (/^(transform|transcribe|transcription|thanks? for watching|thank you for watching|subtitles?(?: by)?|music|silence|inaudible)$/i.test(normalized)) {
    return { text: "", confidence, rejectedReason: "known_hallucination" };
  }
  if (/^(natural computer commands application names|vocabulary dialdo|a short authentication pin spoken)/i.test(normalized)) {
    return { text: "", confidence, rejectedReason: "prompt_leakage" };
  }
  const words = normalized.split(" ").filter(Boolean);
  if (words.length >= 5 && normalizedPrompt && (normalizedPrompt === normalized || normalizedPrompt.startsWith(normalized) || normalized.startsWith(normalizedPrompt))) {
    return { text: "", confidence, rejectedReason: "prompt_leakage" };
  }
  if (confidence !== undefined && confidence < 0.12 && words.length <= 2) {
    return { text: "", confidence, rejectedReason: "very_low_confidence" };
  }
  if (confidence !== undefined && confidence < 0.22 && normalizedPrevious && normalized === normalizedPrevious) {
    return { text: "", confidence, rejectedReason: "low_confidence_context_echo" };
  }
  // A low-confidence long sentence is usually a clipped or noisy call turn;
  // asking once is safer than executing a guessed recipient, filename, or verb.
  if (confidence !== undefined && confidence < 0.20 && words.length >= 4) {
    return { text: "", confidence, rejectedReason: "low_confidence_command" };
  }
  return { text: clean, confidence };
}

async function run(command: string, args: string[], stdin?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: ["pipe", "pipe", "pipe"] });
    const output: Buffer[] = [];
    let error = "";
    child.stdout.on("data", (chunk) => output.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => { error += String(chunk); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(output)) : reject(new Error(error || `${command} exited ${code}`)));
    child.stdin.end(stdin);
  });
}

function commandSpec(raw: string | undefined, replacements: Record<string, string>) {
  if (!raw) throw new Error("Local speech command is not configured.");
  const values = JSON.parse(raw) as string[];
  if (!Array.isArray(values) || values.length === 0) throw new Error("Local speech command must be a JSON string array.");
  return { command: values[0]!, args: values.slice(1).map((value) => value.replace(/\{(\w+)\}/g, (_, key: string) => replacements[key] ?? "")) };
}

export class SpeechService {
  constructor(private config: AppConfig) {}

  async transcribe(mulaw: Buffer, hints: TranscriptionHints = {}) {
    return (await this.transcribeDetailed(mulaw, hints)).text;
  }

  async transcribeDetailed(mulaw: Buffer, hints: TranscriptionHints = {}): Promise<TranscriptionResult> {
    const pcm = mulawToPcm(mulaw);
    const wav = pcm16Wav(pcm, 8000);
    if (this.config.speech.provider === "local") {
      const localText = await this.localTranscribe(wav);
      return cleanTranscription(localText, transcriptionPrompt(hints), undefined, hints.previousText);
    }
    if (!hasOpenAI(this.config)) throw new Error("Cloud transcription is not configured.");
    const prompt = transcriptionPrompt(hints);
    const model = transcriptionModelForHints(this.config, hints);
    const form = new FormData();
    form.append("model", model);
    form.append("prompt", prompt);
    form.append("response_format", "json");
    if (model === "gpt-transcribe") {
      // The newer transcribe endpoint uses a languages array and keywords;
      // it does not support the legacy language/include/logprobs fields.
      form.append("languages[]", "en");
      form.append("keywords[]", "DialDo");
      form.append("keywords[]", "Downloads");
      form.append("keywords[]", "WhatsApp");
      form.append("keywords[]", "Netflix");
    } else {
      form.append("language", "en");
      form.append("temperature", "0");
      form.append("include[]", "logprobs");
    }
    form.append("file", new Blob([wav], { type: "audio/wav" }), "utterance.wav");
    const response = await fetch(openAIEndpoint(this.config, "audio/transcriptions"), {
      method: "POST", headers: openAIHeaders(this.config), body: form, signal: AbortSignal.timeout(45_000)
    });
    if (!response.ok) throw new Error(`Transcription failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    const body = await response.json() as { text?: string; logprobs?: Array<{ logprob?: number }> };
    const probabilities = (body.logprobs ?? []).map((item) => Number(item.logprob)).filter(Number.isFinite);
    const confidence = probabilities.length ? Math.exp(probabilities.reduce((sum, value) => sum + value, 0) / probabilities.length) : undefined;
    const result = cleanTranscription(String(body.text ?? ""), prompt, confidence, hints.confirmationMode ? "" : hints.previousText);
    logger.debug({
      audioMs: Math.round(mulaw.length / 8), averageAmplitude: Math.round(averageAmplitude(mulaw)),
      confidence: result.confidence, rejectedReason: result.rejectedReason, model
    }, "phone audio transcribed");
    return result;
  }

  async synthesize(text: string) {
    if (this.config.speech.provider === "local") return this.localSynthesize(text);
    if (!hasOpenAI(this.config)) throw new Error("Cloud speech synthesis is not configured.");
    const response = await fetch(openAIEndpoint(this.config, "audio/speech"), {
      method: "POST",
      headers: openAIHeaders(this.config, { "content-type": "application/json" }),
      body: JSON.stringify({ model: this.config.openai.ttsModel, voice: this.config.openai.ttsVoice, input: text, response_format: "pcm" }),
      signal: AbortSignal.timeout(30_000)
    });
    if (!response.ok) throw new Error(`Speech synthesis failed (${response.status}): ${(await response.text()).slice(0, 300)}`);
    const pcm24k = pcmFromBuffer(Buffer.from(await response.arrayBuffer()));
    return pcmToMulaw(resamplePcm(pcm24k, 24000, 8000));
  }

  private async localTranscribe(wav: Buffer) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "dialdo-stt-"));
    const input = path.join(dir, "utterance.wav");
    try {
      await writeFile(input, wav, { mode: 0o600 });
      const spec = commandSpec(this.config.speech.whisperCommand, { input });
      return (await run(spec.command, spec.args)).toString("utf8").trim();
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  private async localSynthesize(text: string) {
    const spec = commandSpec(this.config.speech.piperCommand, {});
    const raw = await run(spec.command, spec.args, text);
    logger.debug({ bytes: raw.length }, "local speech synthesized");
    return pcmToMulaw(resamplePcm(pcmFromBuffer(raw), this.config.speech.piperSampleRate, 8000));
  }
}
