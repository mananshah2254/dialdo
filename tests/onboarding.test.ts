import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");

function nextStep(state: Record<string, unknown>) {
  const context = createContext({ crypto: { randomUUID }, fixture: state });
  runInContext(source.slice(0, source.indexOf("function escapeHtml")), context);
  return runInContext("state = fixture; nextOnboardingStep()", context);
}

describe("public paid onboarding", () => {
  it("shows Google sign-in before subscription", () => {
    expect(nextStep({ account: { signedIn: false } })).toBe(0);
  });
  it.each(["inactive", "trialing", "launch_free", "disabled", "grace"])("does not claim a number for %s state", (state) => {
    expect(nextStep({ account: { signedIn: true }, billing: { allowed: true, state } })).toBe(1);
  });
  it("only assigns numbers after paid verification and restores returning paid accounts", () => {
    const account = { signedIn: true }; const billing = { allowed: true, state: "active" };
    expect(nextStep({ account, billing, users: [] })).toBe(2);
    expect(nextStep({ account, billing, users: [{ phoneNumber: "+13125550111" }] })).toBe(3);
    expect(nextStep({ account, billing: { ...billing, allowed: false } })).toBe(1);
  });
  it("replaces invitation entry with recurring-price and no-trial disclosure", () => {
    expect(html).not.toContain('id="setupAccessCode"');
    expect(html).toContain('id="setupMonthlyPrice"');
    expect(html).toContain("No free trial.");
    expect(source).not.toContain("async function verifyAccessCode");
  });
});
