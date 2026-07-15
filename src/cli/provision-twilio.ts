import twilio from "twilio";
import { config } from "../config.js";
import { TaskStore } from "../store.js";

const purchase = process.argv.includes("--purchase");
const areaArg = process.argv.find((value) => value.startsWith("--area-code="));
const areaCode = areaArg ? Number(areaArg.split("=")[1]) : undefined;
const userId = process.argv.find((value) => value.startsWith("--user="))?.split("=")[1];
if (!userId) throw new Error("--user=<id> is required; each purchased number must belong to a user profile.");
if (areaCode !== undefined && (!Number.isInteger(areaCode) || areaCode < 200 || areaCode > 999)) throw new Error("--area-code must be a valid three-digit area code.");
const { accountSid, authToken } = config.twilio;
if (!accountSid || !authToken || !config.publicBaseUrl) throw new Error("TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and PUBLIC_BASE_URL are required.");
const client = twilio(accountSid, authToken);

const store = new TaskStore(config.dataDir);
await store.load();
const user = store.getUser(userId);
if (!user) throw new Error(`User ${userId} does not exist. Create it with npm run users first.`);
let number = user.phoneNumber;
if (!number) {
  const candidates = await client.availablePhoneNumbers("US").local.list({ areaCode, voiceEnabled: true, limit: 5 });
  if (!candidates.length) throw new Error("No matching US local numbers were found.");
  console.log("Available numbers:");
  for (const candidate of candidates) console.log(`  ${candidate.phoneNumber} — ${candidate.locality ?? ""}, ${candidate.region ?? ""}`);
  if (!purchase) {
    console.log("Dry run only. Re-run with --purchase to buy the first number and configure its webhook.");
    process.exit(0);
  }
  const bought = await client.incomingPhoneNumbers.create({ phoneNumber: candidates[0]!.phoneNumber, voiceUrl: `${config.publicBaseUrl}/twilio/voice`, voiceMethod: "POST" });
  number = bought.phoneNumber;
  user.phoneNumber = number;
  store.putUser(user);
  console.log(`Purchased and assigned ${number} to ${user.name} (${user.id}).`);
} else {
  const existing = await client.incomingPhoneNumbers.list({ phoneNumber: number, limit: 1 });
  if (!existing[0]) throw new Error(`Twilio number ${number} was not found in this account.`);
  await existing[0].update({ voiceUrl: `${config.publicBaseUrl}/twilio/voice`, voiceMethod: "POST" });
  console.log(`Configured ${number} to POST to ${config.publicBaseUrl}/twilio/voice.`);
}
store.close();
