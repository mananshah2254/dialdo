import { describe, expect, it } from "vitest";
import { createGoogleSignIn, createGoogleWorkspaceAuthorization } from "../src/account-auth.js";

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

  it("creates a PKCE-protected optional Workspace request with only bounded tool scopes", () => {
    const result = createGoogleWorkspaceAuthorization({
      clientId: "test.apps.googleusercontent.com",
      clientSecret: "test-secret",
      redirectUri: "https://voice.example.com/v1/auth/google/callback"
    }, "workspace.state");
    const url = new URL(result.url);
    const scopes = new Set((url.searchParams.get("scope") ?? "").split(" "));
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("prompt")).toContain("consent");
    expect(url.searchParams.get("state")).toBe("workspace.state");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(scopes).toContain("https://www.googleapis.com/auth/gmail.send");
    expect(scopes).toContain("https://www.googleapis.com/auth/calendar.events");
    expect(scopes).toContain("https://www.googleapis.com/auth/drive.file");
    expect([...scopes].some((scope) => scope.includes("gmail.readonly"))).toBe(false);
    expect([...scopes].some((scope) => scope.includes("calendar.readonly"))).toBe(false);
  });
});
