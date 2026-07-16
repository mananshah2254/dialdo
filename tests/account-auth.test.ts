import { describe, expect, it } from "vitest";
import { createGoogleSignIn } from "../src/account-auth.js";

describe("Google account authentication", () => {
  it("creates a minimal OpenID Connect request protected by state and PKCE", () => {
    const result = createGoogleSignIn({
      clientId: "test.apps.googleusercontent.com",
      clientSecret: "test-secret",
      redirectUri: "https://voice.example.com/v1/auth/google/callback"
    }, "anti-forgery-state");
    const url = new URL(result.url);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toContain("openid");
    expect(url.searchParams.get("scope")).toContain("email");
    expect(url.searchParams.get("state")).toBe("anti-forgery-state");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeTruthy();
    expect(result.verifier.length).toBeGreaterThanOrEqual(43);
  });

  it("fails closed when account credentials have not been configured", () => {
    expect(() => createGoogleSignIn({ redirectUri: "https://voice.example.com/v1/auth/google/callback" }, "state"))
      .toThrow("Google sign-in is not configured");
  });
});
