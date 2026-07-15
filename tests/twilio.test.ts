import { describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import { completionVoiceXml, mediaVoiceXml } from "../src/twilio.js";

describe("Twilio call completion", () => {
  it("continues a closed media stream directly into Hangup", () => {
    const xml = mediaVoiceXml({ ...config, publicBaseUrl: "https://voice.example.com" }, "+13125550101", "+13125550100", true);
    expect(xml).toContain("</Connect><Hangup/>");
  });

  it("speaks the terminal result once and then hangs up", () => {
    const xml = completionVoiceXml("Done. India's Got Talent is playing.");
    expect(xml).toContain("<Say>Done. India's Got Talent is playing.</Say>");
    expect(xml).toContain("<Hangup/>");
  });
});
