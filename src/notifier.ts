import twilio from "twilio";
import type { AppConfig } from "./config.js";
import type { TaskRecord, UserProfile } from "./types.js";
import type { GoogleService } from "./integrations/google.js";
import { sendManagedSms } from "./managed-api.js";

export class Notifier {
  constructor(private config: AppConfig, private google?: GoogleService) {}

  async send(task: TaskRecord, user?: UserProfile) {
    const message = `DialDo ${task.status}: ${task.result?.summary ?? task.error ?? task.title}`.slice(0, 1500);
    const channel = user?.notifyChannel ?? this.config.notify.channel;
    const to = user?.notifyTo ?? this.config.notify.to;
    if (channel === "none") return;
    if (channel === "sms") {
      const { accountSid, authToken, phoneNumber } = this.config.twilio;
      const from = user?.phoneNumber ?? phoneNumber;
      if (this.config.controlPlane.url && to) { await sendManagedSms(this.config, { to, body: message }); return; }
      if (!accountSid || !authToken || !from || !to) throw new Error("SMS notification is not configured.");
      await twilio(accountSid, authToken).messages.create({ from, to, body: message });
      return;
    }
    if (this.google && to && !this.config.notify.emailWebhook) {
      const status = await this.google.connectionStatus(user?.id ?? "legacy");
      if (!status.connected) throw new Error("Email notifications require Google Email & Calendar to be connected in DialDo Setup.");
      await this.google.sendEmail(user?.id ?? "legacy", to, `DialDo: ${task.status}`, message);
      return;
    }
    if (!this.config.notify.emailWebhook || !to) throw new Error("Email notification is not configured.");
    const response = await fetch(this.config.notify.emailWebhook, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ to, subject: `DialDo: ${task.status}`, text: message }),
      signal: AbortSignal.timeout(10_000)
    });
    if (!response.ok) throw new Error(`Email webhook returned ${response.status}`);
  }
}
