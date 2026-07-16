import { createHash, randomBytes } from "node:crypto";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";

export type GoogleAccountAuthConfig = {
  clientId?: string;
  clientSecret?: string;
  redirectUri: string;
};

export type GoogleIdentity = {
  subject: string;
  email: string;
  name: string;
  picture?: string;
};

function base64Url(bytes: Buffer) {
  return bytes.toString("base64url");
}

export function createGoogleSignIn(config: GoogleAccountAuthConfig, state: string) {
  if (!config.clientId || !config.clientSecret) {
    throw Object.assign(new Error("Google sign-in is not configured yet."), { statusCode: 503 });
  }
  const verifier = base64Url(randomBytes(48));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
  const url = oauth.generateAuthUrl({
    access_type: "online",
    scope: ["openid", "email", "profile"],
    prompt: "select_account",
    state,
    code_challenge: challenge,
    code_challenge_method: CodeChallengeMethod.S256,
    include_granted_scopes: true
  });
  return { url, verifier };
}

export async function completeGoogleSignIn(config: GoogleAccountAuthConfig, code: string, verifier: string): Promise<GoogleIdentity> {
  if (!config.clientId || !config.clientSecret) {
    throw Object.assign(new Error("Google sign-in is not configured yet."), { statusCode: 503 });
  }
  const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
  const { tokens } = await oauth.getToken({ code, codeVerifier: verifier });
  if (!tokens.id_token) throw new Error("Google did not return an identity token.");
  const ticket = await oauth.verifyIdToken({ idToken: tokens.id_token, audience: config.clientId });
  const payload = ticket.getPayload();
  if (!payload?.sub || !payload.email || payload.email_verified !== true) throw new Error("Google did not return a verified account.");
  return {
    subject: payload.sub,
    email: payload.email.toLowerCase(),
    name: payload.name?.trim() || payload.email.split("@")[0] || "DialDo user",
    ...(payload.picture ? { picture: payload.picture } : {})
  };
}
