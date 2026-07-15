import { describe, expect, it } from "vitest";
import { mulawToPcmSample, pcm16Wav, pcmToMulawSample, resamplePcm } from "../src/audio.js";

describe("telephony audio codecs", () => {
  it("round-trips speech-range PCM through mu-law", () => {
    for (const sample of [-20000, -5000, -500, 0, 500, 5000, 20000]) {
      const decoded = mulawToPcmSample(pcmToMulawSample(sample));
      expect(Math.abs(decoded - sample)).toBeLessThan(Math.max(300, Math.abs(sample) * 0.1));
    }
  });
  it("creates a valid mono PCM WAV", () => {
    const wav = pcm16Wav(new Int16Array([1, -1, 20]), 8000);
    expect(wav.subarray(0, 4).toString()).toBe("RIFF");
    expect(wav.readUInt32LE(24)).toBe(8000);
    expect(wav.length).toBe(50);
  });
  it("resamples to the requested duration", () => expect(resamplePcm(new Int16Array(24000), 24000, 8000).length).toBe(8000));
});
