import type { AppConfig } from "./config.js";
import type { Risk } from "./types.js";
import type { UserProfile } from "./types.js";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export class SecurityPolicy {
  constructor(private config: AppConfig) {}

  callerAllowed(caller: string, user?: UserProfile) {
    if (user) return user.enabled && user.allowedCallers.includes(caller);
    return (!this.config.production && this.config.allowedCallers.size === 0) || this.config.allowedCallers.has(caller);
  }

  pinRequired(user?: UserProfile) { return user ? Boolean(user.pinHash) : this.config.requirePin && Boolean(this.config.pairingPin); }

  pinMatches(utterance: string, user?: UserProfile) {
    const spoken = extractPinDigits(utterance);
    if (user?.pinHash) return verifyPin(spoken, user.pinHash);
    if (!this.config.pairingPin) return true;
    return spoken === this.config.pairingPin;
  }

  requiresConfirmation(risk: Risk) { return risk !== "read"; }

  confirmationMatches(utterance: string) {
    if (this.denialMatches(utterance)) return false;
    const normalized = utterance.toLowerCase().replace(/[^a-z0-9 ]/g, " ");
    return /\b(confirm|confirmed|yes|yeah|yep|sure|okay|ok|proceed|approve|approved|continue|correct|right|start)\b|\b(do it|go ahead|that is right|that s right|please do)\b/.test(normalized);
  }

  denialMatches(utterance: string) {
    return /\b(no|cancel|stop|deny|never\s*mind|do not|don['’]?t|not now|wait)\b/i.test(utterance);
  }

  supersedesPending(utterance: string) { return /^\s*(actually|instead|change that|rather)\b/i.test(utterance); }
}

export function extractPinDigits(utterance: string) {
  const numeric = utterance.replace(/\D/g, "");
  if (numeric.length >= 4) return numeric;
  const words: Record<string, string> = {
    zero: "0", oh: "0", o: "0", one: "1", won: "1", two: "2", to: "2", too: "2",
    three: "3", four: "4", for: "4", five: "5", six: "6", seven: "7", eight: "8", ate: "8", nine: "9"
  };
  return utterance.toLowerCase().match(/[a-z]+|\d/g)?.map((token) => /^\d$/.test(token) ? token : words[token] ?? "").join("") ?? "";
}

export function hashPin(pin: string) {
  if (!/^\d{4,12}$/.test(pin)) throw new Error("PIN must contain 4–12 digits.");
  const salt = randomBytes(16);
  const hash = scryptSync(pin, salt, 32);
  return `scrypt:${salt.toString("base64")}:${hash.toString("base64")}`;
}

export function verifyPin(pin: string, encoded: string) {
  try {
    const [algorithm, saltValue, hashValue] = encoded.split(":");
    if (algorithm !== "scrypt" || !saltValue || !hashValue) return false;
    const expected = Buffer.from(hashValue, "base64");
    const actual = scryptSync(pin, Buffer.from(saltValue, "base64"), expected.length);
    return timingSafeEqual(actual, expected);
  } catch { return false; }
}
