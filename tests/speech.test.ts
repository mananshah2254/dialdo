import { describe, expect, it } from "vitest";
import { cleanTranscription, transcriptionModelForHints } from "../src/speech.js";
import { config } from "../src/config.js";

describe("phone transcription cleanup", () => {
  it("rejects prompt leakage and known silence hallucinations", () => {
    expect(cleanTranscription("Natural computer commands, application names, file names, email addresses, and dates.").text).toBe("");
    expect(cleanTranscription("Transform.").text).toBe("");
    expect(cleanTranscription("Thanks for watching.").text).toBe("");
  });

  it("preserves real commands, filenames, numbers, and negation", () => {
    const text = "Do not open EAD.pdf; open Manan_EAD.pdf from Downloads.";
    expect(cleanTranscription(text, "Vocabulary: Chrome, Downloads, EAD.pdf", 0.76).text).toBe(text);
  });

  it("rejects very-low-confidence one-word noise without discarding normal short approvals", () => {
    expect(cleanTranscription("Maybe", "", 0.05).text).toBe("");
    expect(cleanTranscription("Confirm", "", 0.72).text).toBe("Confirm");
  });

  it("uses fast transcription for PINs and confirmations without lowering command accuracy", () => {
    expect(transcriptionModelForHints(config, {})).toBe("gpt-4o-mini-transcribe");
    expect(transcriptionModelForHints(config, { pinMode: true })).toBe("gpt-4o-mini-transcribe");
    expect(transcriptionModelForHints(config, { confirmationMode: true })).toBe("gpt-4o-mini-transcribe");
  });
});
