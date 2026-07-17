import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import type { GoogleService } from "../src/integrations/google.js";
import { createRegistry } from "../src/plugins/builtins.js";
import type { ToolContext } from "../src/types.js";

const created: string[] = [];
afterEach(async () => { await Promise.all(created.splice(0).map((folder) => rm(folder, { recursive: true, force: true }))); });

describe("integration intent resolution", () => {
  it("uses the profile email and fuzzy-matches a spoken attachment name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dialdo-email-")); created.push(root); const attachment = path.join(root, "Manan_Q3 Pitch.pptx"); await writeFile(attachment, "presentation");
    let sent: { to: string; attachments: string[] } | undefined;
    const google = { configured: () => true, connectionStatus: async () => ({ available: true, connected: true, pending: false }), sendEmail: async (_userId: string, to: string, _subject: string, _body: string, attachments: string[]) => { sent = { to, attachments }; return { ok: true, summary: "sent" }; } } as unknown as GoogleService;
    const registry = createRegistry({ ...config, workspaceRoot: root }, google);
    const context: ToolContext = { caller: "+13125550101", taskId: "test", userId: "test", workspaceRoot: root, preferredEmail: "owner@example.com" };
    const result = await registry.get("send_email")!.execute({ subject: "Q3 Pitch", body: "Attached.", attachments: ["Q3 Pitch.pptx"] }, context);
    expect(result.ok).toBe(true); expect(sent).toEqual({ to: "owner@example.com", attachments: [attachment] });
  });
});
