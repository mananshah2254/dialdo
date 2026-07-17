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

export type GoogleWorkspaceTokens = {
  refreshToken: string;
  accessToken?: string;
  expiresIn?: number;
  email?: string;
};

export const GOOGLE_WORKSPACE_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/drive.file"
];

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

export function createGoogleWorkspaceAuthorization(config: GoogleAccountAuthConfig, state: string) {
  if (!config.clientId || !config.clientSecret) {
    throw Object.assign(new Error("Google email and calendar access is not configured yet."), { statusCode: 503 });
  }
  const verifier = base64Url(randomBytes(48));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
  const url = oauth.generateAuthUrl({
    access_type: "offline",
    scope: GOOGLE_WORKSPACE_SCOPES,
    prompt: "consent select_account",
    state,
    code_challenge: challenge,
    code_challenge_method: CodeChallengeMethod.S256,
    include_granted_scopes: true
  });
  return { url, verifier };
}

export async function completeGoogleWorkspaceAuthorization(
  config: GoogleAccountAuthConfig,
  code: string,
  verifier: string
): Promise<GoogleWorkspaceTokens> {
  if (!config.clientId || !config.clientSecret) {
    throw Object.assign(new Error("Google email and calendar access is not configured yet."), { statusCode: 503 });
  }
  const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
  const { tokens } = await oauth.getToken({ code, codeVerifier: verifier });
  if (!tokens.refresh_token) throw new Error("Google did not return long-term access. Reconnect and approve the requested permissions.");
  let email: string | undefined;
  if (tokens.id_token) {
    const ticket = await oauth.verifyIdToken({ idToken: tokens.id_token, audience: config.clientId });
    const payload = ticket.getPayload();
    if (payload?.email_verified === true && payload.email) email = payload.email.toLowerCase();
  }
  return {
    refreshToken: tokens.refresh_token,
    ...(tokens.access_token ? { accessToken: tokens.access_token } : {}),
    ...(tokens.expiry_date ? { expiresIn: Math.max(1, Math.floor((tokens.expiry_date - Date.now()) / 1000)) } : {}),
    ...(email ? { email } : {})
  };
}

export async function refreshGoogleWorkspaceAccessToken(config: GoogleAccountAuthConfig, refreshToken: string) {
  if (!config.clientId || !config.clientSecret) {
    throw Object.assign(new Error("Google email and calendar access is not configured yet."), { statusCode: 503 });
  }
  const oauth = new OAuth2Client(config.clientId, config.clientSecret, config.redirectUri);
  oauth.setCredentials({ refresh_token: refreshToken });
  const { credentials } = await oauth.refreshAccessToken();
  if (!credentials.access_token) throw new Error("Google did not return an access token. Reconnect Google in DialDo.");
  return {
    accessToken: credentials.access_token,
    expiresIn: credentials.expiry_date ? Math.max(1, Math.floor((credentials.expiry_date - Date.now()) / 1000)) : 3600
  };
}
