import twilio from "twilio";

export type OwnedPhoneNumber = { sid: string; phoneNumber: string; voice: boolean };
export type AvailablePhoneNumber = { phoneNumber: string };

export interface PhoneInventory {
  listOwned(): Promise<OwnedPhoneNumber[]>;
  configureOwned(sid: string, voiceUrl: string): Promise<void>;
  search(areaCode: number): Promise<AvailablePhoneNumber[]>;
  purchase(phoneNumber: string, voiceUrl: string): Promise<{ sid: string; phoneNumber: string }>;
  release(sid: string): Promise<void>;
}

export type ProvisionedNumber = { sid: string; phoneNumber: string; purchased: boolean };

function usAreaCode(phoneNumber: string) {
  const digits = phoneNumber.replace(/\D/g, "");
  return digits.length === 11 && digits.startsWith("1") ? digits.slice(1, 4) : "";
}

export async function provisionDedicatedNumber(inventory: PhoneInventory, input: {
  areaCode: number;
  assignedNumbers: Iterable<string>;
  publicBaseUrl: string;
}): Promise<ProvisionedNumber> {
  const assigned = new Set(input.assignedNumbers);
  const voiceUrl = `${input.publicBaseUrl.replace(/\/$/, "")}/twilio/voice`;
  const owned = await inventory.listOwned();
  const reusable = owned.find((number) => number.voice && !assigned.has(number.phoneNumber) && usAreaCode(number.phoneNumber) === String(input.areaCode));
  if (reusable) {
    await inventory.configureOwned(reusable.sid, voiceUrl);
    return { sid: reusable.sid, phoneNumber: reusable.phoneNumber, purchased: false };
  }
  const available = await inventory.search(input.areaCode);
  const candidate = available[0];
  if (!candidate) throw Object.assign(new Error(`No voice and SMS numbers are currently available in area code ${input.areaCode}. Try a nearby area code.`), { statusCode: 404 });
  const bought = await inventory.purchase(candidate.phoneNumber, voiceUrl);
  return { ...bought, purchased: true };
}

export function createTwilioPhoneInventory(accountSid: string, authToken: string): PhoneInventory {
  const client = twilio(accountSid, authToken);
  return {
    async listOwned() {
      const rows = await client.incomingPhoneNumbers.list({ limit: 100 });
      return rows.map((row) => ({ sid: row.sid, phoneNumber: row.phoneNumber, voice: Boolean(row.capabilities?.voice) }));
    },
    async configureOwned(sid, voiceUrl) {
      await client.incomingPhoneNumbers(sid).update({ voiceUrl, voiceMethod: "POST" });
    },
    async search(areaCode) {
      const rows = await client.availablePhoneNumbers("US").local.list({ areaCode, voiceEnabled: true, smsEnabled: true, limit: 1 });
      return rows.map((row) => ({ phoneNumber: row.phoneNumber }));
    },
    async purchase(phoneNumber, voiceUrl) {
      const bought = await client.incomingPhoneNumbers.create({ phoneNumber, voiceUrl, voiceMethod: "POST" });
      return { sid: bought.sid, phoneNumber: bought.phoneNumber };
    },
    async release(sid) {
      await client.incomingPhoneNumbers(sid).remove();
    }
  };
}
