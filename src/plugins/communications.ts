import os from "node:os";
import path from "node:path";
import { stat } from "node:fs/promises";
import type { AppConfig } from "../config.js";
import type { ToolContext, ToolDefinition } from "../types.js";
import { resolveClosestFile, selectFiles } from "./productivity.js";
import type { ToolRegistry } from "./registry.js";
import { executeVisualComputerTask } from "./visual-computer.js";

function inside(candidate: string, root: string) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function workspacePath(raw: string, context: ToolContext) {
  const expanded = raw === "~" ? os.homedir() : raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : raw;
  const resolved = path.resolve(context.workspaceRoot, expanded);
  if (!inside(resolved, context.workspaceRoot)) throw new Error("The requested file is outside this user's allowed workspace.");
  return resolved;
}

async function requestedAttachment(input: Record<string, unknown>, context: ToolContext) {
  const folder = workspacePath(String(input.folder ?? "~/Downloads"), context);
  if (!(await stat(folder)).isDirectory()) throw new Error(`${folder} is not a folder.`);
  const requested = String(input.file ?? "").trim();
  if (requested) {
    const candidate = workspacePath(path.isAbsolute(requested) || requested.startsWith("~/") ? requested : path.join(folder, requested), context);
    return resolveClosestFile(candidate, context.workspaceRoot);
  }
  const fileType = String(input.fileType ?? "pdf").replace(/^\./, "").toLowerCase();
  const selected = await selectFiles(folder, fileType, 1, "newest");
  if (!selected[0]) throw new Error(`No ${fileType.toUpperCase()} file was found in ${path.basename(folder)}.`);
  return { path: selected[0], matched: false, score: 1 };
}

export function registerCommunicationTools(registry: ToolRegistry, config: AppConfig) {
  const whatsappFile: ToolDefinition = {
    name: "send_whatsapp_file",
    description: "Fuzzy-resolve a local file (or choose the newest requested file type), open the exact WhatsApp contact, attach the file, send it once, and visually verify the sent file bubble. Use this instead of merely opening WhatsApp for any WhatsApp attachment request.",
    risk: "dangerous",
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: {
        contact: { type: "string", description: "The exact spoken WhatsApp contact or group name." },
        file: { type: "string", description: "A filename or absolute/workspace-relative file path. Fuzzy filename matching is supported." },
        folder: { type: "string", description: "Folder to search when file is only a name; defaults to ~/Downloads." },
        fileType: { type: "string", enum: ["pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "png", "jpg", "jpeg"] }
      },
      required: ["contact"]
    },
    async execute(input, context) {
      const contact = String(input.contact ?? "").replace(/[\r\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
      if (!contact || /^(?:the |a )?(?:contact|person|recipient|someone|them)$/i.test(contact)) return { ok: false, summary: "The WhatsApp contact name is required." };
      let attachment;
      try { attachment = await requestedAttachment(input, context); }
      catch (error) { return { ok: false, summary: (error as Error).message }; }
      const result = await executeVisualComputerTask(config, {
        application: "WhatsApp",
        maxSteps: 12,
        goal: `Send the existing local file at “${attachment.path}” to the exact WhatsApp contact or group “${contact}”. Search for and open that exact chat. Use WhatsApp's attachment or document control. In a macOS file chooser, press Command+Shift+G, enter the exact path, and choose Open. Wait for the attachment preview, send exactly once, and finish only when the file appears as a sent bubble in “${contact}”. Never select a different recipient.`
      }, context);
      if (!result.ok) return result;
      const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : {};
      return {
        ok: true,
        summary: `Sent ${path.basename(attachment.path)} to ${contact} in WhatsApp and verified the sent file.`,
        data: { ...data, path: attachment.path, contact, matched: attachment.matched, taskComplete: true, effects: ["whatsapp_file_sent", "whatsapp_message_sent"] }
      };
    }
  };
  registry.register(whatsappFile);
}
