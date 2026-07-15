import type { CriterionProgress, ExecutionRecord, GoalPlan, ToolResult } from "./types.js";

const OUTCOME_LABELS: Record<string, string> = {
  whatsapp_file_sent: "the requested file is visibly sent in the intended WhatsApp chat",
  whatsapp_message_sent: "the WhatsApp message is visibly sent to the intended contact",
  email_sent: "the requested email is accepted for delivery to the intended recipient",
  sms_sent: "the requested text message is accepted for delivery",
  calendar_created: "the requested calendar event exists",
  file_uploaded: "the requested file upload completes",
  document_summarized: "the requested document summary is created",
  file_created: "the requested output file exists",
  file_updated: "the requested existing file is updated and saved",
  file_opened: "the requested local file is opened",
  media_playing: "the requested media is visibly playing",
  installer_downloaded: "the requested installer finishes downloading",
  system_locked: "the Mac is locked",
  browser_history_cleared: "the requested browser history is cleared",
  applications_closed: "the requested applications are closed"
};

function add(outcomes: Set<string>, condition: boolean, outcome: string) {
  if (condition) outcomes.add(outcome);
}

export function requiredOutcomesForRequest(request: string) {
  const text = request.toLowerCase(); const outcomes = new Set<string>();
  const send = /\b(send|share|attach|message|forward)\b/.test(text);
  const file = /\b(file|pdf|document|spreadsheet|presentation|photo|image|attachment|downloads?)\b|\.(?:pdf|docx?|xlsx?|pptx?|png|jpe?g)\b/.test(text);
  const whatsapp = /\bwhats?app\b/.test(text);
  add(outcomes, whatsapp && send && file, "whatsapp_file_sent");
  add(outcomes, whatsapp && send && !file, "whatsapp_message_sent");
  add(outcomes, /\b(email|mail)\b/.test(text) && send, "email_sent");
  add(outcomes, /\b(text|sms)\b/.test(text) && /\b(send|text|message|notify)\b/.test(text), "sms_sent");
  add(outcomes, /\b(calendar|meeting|appointment|event)\b/.test(text) && /\b(schedule|create|add|book|invite)\b/.test(text), "calendar_created");
  add(outcomes, /\bupload\b/.test(text), "file_uploaded");
  add(outcomes, /\bsummar(?:y|ize|ise|ized|ised)\b/.test(text), "document_summarized");
  add(outcomes, /\b(download|get|save|keep)\b/.test(text) && /\b(installer|dmg|discord for mac)\b/.test(text), "installer_downloaded");
  add(outcomes, /\b(play|watch|start playback|latest episode|next episode)\b/.test(text) && /\b(youtube|netflix|spotify|video|episode|song|stream|playlist|media)\b/.test(text), "media_playing");
  add(outcomes, /\b(open|show|launch)\b/.test(text) && file && !send && !/\bsummar(?:y|ize|ise|ized|ised)\b/.test(text), "file_opened");
  add(outcomes, /\b(append|dictate|add (?:this|a|the|new)|type (?:this|that))\b/.test(text) && /\b(file|document|note|ideas?)\b/.test(text), "file_updated");
  add(outcomes, /\b(create|make|write|save)\b/.test(text) && /\b(new |output )?(?:file|document|spreadsheet|text file|word document)\b/.test(text) && !send, "file_created");
  add(outcomes, /\block\b/.test(text) && /\b(mac|computer|system|screen|it)\b/.test(text), "system_locked");
  add(outcomes, /\b(clear|erase|delete)\b.*\b(browser |browsing )?history\b/.test(text), "browser_history_cleared");
  add(outcomes, /\b(close|quit|exit)\b.*\b(apps?|applications?|programs?|everything)\b/.test(text), "applications_closed");
  return [...outcomes];
}

function resultData(result: ToolResult) {
  return result.data && typeof result.data === "object" && !Array.isArray(result.data) ? result.data as Record<string, unknown> : undefined;
}

export function effectsForToolResult(name: string, input: Record<string, unknown>, result: ToolResult) {
  if (!result.ok) return [];
  const effects = new Set<string>(); const data = resultData(result);
  if (Array.isArray(data?.effects)) for (const effect of data.effects) effects.add(String(effect));
  if (name === "send_email") effects.add("email_sent");
  if (name === "send_sms") effects.add("sms_sent");
  if (name === "create_calendar_event") effects.add("calendar_created");
  if (name === "upload_google_drive") effects.add("file_uploaded");
  if (name === "summarize_document") { effects.add("document_summarized"); effects.add("file_created"); }
  if (["write_text_file", "create_document", "research_to_document", "research_to_spreadsheet"].includes(name)) effects.add("file_created");
  if (["append_text_file", "dictate_to_document"].includes(name)) effects.add("file_updated");
  if (["open_files", "open_item"].includes(name)) effects.add("file_opened");
  if (name === "download_application_installer") effects.add("installer_downloaded");
  if (name === "play_youtube") effects.add("media_playing");
  if (name === "emergency_lockdown") { effects.add("system_locked"); effects.add("browser_history_cleared"); effects.add("applications_closed"); }
  if (name === "send_whatsapp_file") { effects.add("whatsapp_file_sent"); effects.add("whatsapp_message_sent"); }
  if (name === "visual_computer_task" && data?.taskComplete === true) {
    for (const effect of requiredOutcomesForRequest(String(input.goal ?? ""))) effects.add(effect);
  }
  return [...effects];
}

export function compactResultEvidence(result: ToolResult): Record<string, unknown> | undefined {
  if (Array.isArray(result.data)) return { items: result.data.slice(0, 20).map((item) => String(item).slice(0, 1000)) };
  const data = resultData(result); if (!data) return undefined;
  const evidence: Record<string, unknown> = {};
  for (const key of ["path", "source", "output", "target", "url", "to", "contact", "taskComplete", "matched", "evidence", "outcome", "blocked"]) {
    if (key in data) evidence[key] = typeof data[key] === "string" ? String(data[key]).slice(0, 2000) : data[key];
  }
  for (const key of ["files", "opened", "matches"]) {
    if (Array.isArray(data[key])) evidence[key] = (data[key] as unknown[]).slice(0, 20).map((item) => String(item).slice(0, 1000));
  }
  return Object.keys(evidence).length ? evidence : undefined;
}

export function completionAudit(originalRequest: string, goal: GoalPlan, history: ExecutionRecord[], progress: CriterionProgress[]) {
  const required = requiredOutcomesForRequest(`${originalRequest}\n${goal.objective}\n${goal.successCriteria.join("\n")}`);
  const observed = new Set(history.filter((record) => record.ok).flatMap((record) => record.effects ?? []));
  const missing = required.filter((outcome) => !observed.has(outcome));
  const unmetCriteria = progress.length ? progress.filter((criterion) => criterion.status !== "met").map((criterion) => criterion.criterion) : [];
  return {
    ok: missing.length === 0 && unmetCriteria.length === 0,
    required,
    observed: [...observed],
    missing,
    unmetCriteria,
    explanation: [
      ...missing.map((outcome) => OUTCOME_LABELS[outcome] ?? outcome.replaceAll("_", " ")),
      ...unmetCriteria.map((criterion) => `criterion not yet verified: ${criterion}`)
    ]
  };
}
