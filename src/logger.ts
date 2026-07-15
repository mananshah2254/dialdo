import pino from "pino";
import { config } from "./config.js";

export const logger = pino({
  level: config.logLevel,
  redact: {
    paths: ["*.authorization", "*.token", "*.refreshToken", "*.access_token", "*.pairingPin", "req.headers.authorization"],
    censor: "[REDACTED]"
  },
  base: { service: "callpilot" },
  timestamp: pino.stdTimeFunctions.isoTime
});
