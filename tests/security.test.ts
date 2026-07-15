import { describe, expect, it } from "vitest";
import { extractPinDigits, hashPin, SecurityPolicy, verifyPin } from "../src/security.js";
import { config } from "../src/config.js";

describe("SecurityPolicy", () => {
  const policy = new SecurityPolicy({ ...config, allowedCallers: new Set(["+13125550123"]) });
  it("rejects unknown callers", () => expect(policy.callerAllowed("+13125550999")).toBe(false));
  it("requires confirmation for side effects", () => {
    expect(policy.requiresConfirmation("read")).toBe(false);
    expect(policy.requiresConfirmation("external")).toBe(true);
  });
  it("recognizes explicit confirmation", () => {
    expect(policy.confirmationMatches("Yes, confirm that")).toBe(true);
    expect(policy.confirmationMatches("Okay, go ahead")).toBe(true);
    expect(policy.confirmationMatches("maybe later")).toBe(false);
    expect(policy.confirmationMatches("Yes, but don't do it")).toBe(false);
    expect(policy.denialMatches("not now")).toBe(true);
  });
  it("hashes and verifies per-user PINs", () => {
    const encoded = hashPin("2468");
    expect(encoded).not.toContain("2468");
    expect(verifyPin("2468", encoded)).toBe(true);
    expect(verifyPin("1357", encoded)).toBe(false);
  });
  it("normalizes spoken PIN digits", () => {
    expect(extractPinDigits("one two three four")).toBe("1234");
    expect(extractPinDigits("one, two, tree, four")).toBe("124");
    expect(extractPinDigits("oh eight 2 nine")).toBe("0829");
    expect(extractPinDigits("My PIN is 1234")).toBe("1234");
  });
});
