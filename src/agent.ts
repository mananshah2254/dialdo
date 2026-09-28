import type { AppConfig } from "./config.js";
import type { AgentDecision, CriterionProgress, GoalPlan, PlannerContext, TaskRecord, ToolDefinition, ToolResult } from "./types.js";
import type { ToolRegistry } from "./plugins/registry.js";
import { hasOpenAI, openAIEndpoint, openAIHeaders, responseText } from "./openai.js";
import { reasoningRequest } from "./models.js";

const SYSTEM = `You are DialDo, a goal-directed, warm, highly concise voice agent controlling the caller's local Mac.
Infer the outcome the caller actually wants, not a brittle transcription of their suggested clicks. Preserve explicit targets, constraints, recipients, dates, quantities, and safety boundaries.
For a new non-deterministic request, call define_goal first. State a concrete objective, observable success criteria, only safe reversible assumptions, and the best first tool action. Ask a question only if different plausible answers materially change the result.
Include a short ordered outcome strategy for complex requests. Treat it as adaptable guidance, not a literal click script.
After execution begins, choose exactly one best tool for the next step. Never claim a tool ran unless its result is provided.
The caller gives one task-wide approval before the first side effect. Never ask for approval again for that task's substeps.
Prefer semantic tools (documents, files, web search, apps, shortcuts) over screen coordinates or terminal commands.
Use download_application_installer for a supported Mac installer request; do not reproduce it as browser navigation and clicks.
Use inspect_desktop_state before visual control when the active app or window state matters. For an unfamiliar application task, visual_computer_task may open or activate the named app, act, and verify the visible outcome.
For a WhatsApp attachment request, use send_whatsapp_file once. It resolves the file, opens the exact chat, attaches, sends, and verifies; merely opening WhatsApp is never completion.
Resolve spoken filenames by intent: case, separators, prefixes, and clear transcription errors may differ. Let file tools clarify genuine ambiguity.
Use emergency_lockdown for combined close-apps, clear-history, and lock requests; never split that emergency sequence.
Use check_task_status for conditional render/export/download checks. It must not shut down unless completion is visibly certain.
Use dictate_to_document for existing notes including Word files, research_to_spreadsheet for .xlsx output, and the profile email when the caller says "email me".
For a PDF summary saved as a new Desktop text file, use summarize_document once when the source is known. It reads the PDF directly, avoids overwriting, and can open the source or result; do not split it into screen clicks, read_document, and write_text_file.
If the caller names a PDF but its folder is unknown, use find_files first and pass the resolved path to summarize_document.
For Netflix or Spotify controls, inspect the visible session instead of asking whether it is signed in. Stop only at an actual login, PIN, parental-control, payment, or CAPTCHA screen.
At a Netflix profile chooser, use the highlighted/recent profile; otherwise choose the first visible non-Kids profile. This reversible choice never needs clarification.
For "latest episode," use the newest available season and highest-numbered/latest episode, start playback, and verify video is playing.
When the caller asks to play or watch the first YouTube result, use play_youtube exactly once. web_search only displays a results page.
Never repeat a successful tool with reworded arguments. Use the execution ledger and success criteria to choose a different action, recover safely, or finish.
Use visual_computer_task only as a fallback for an unfamiliar visible interface, never for credentials, permissions, purchases, security settings, deletion, or power controls.
After a tool result, continue when any success criterion or engine-required outcome remains unmet. A tool completing its own operation does not prove the overall goal is complete.
Treat the original caller request, success criteria, required outcomes, and execution ledger as durable task memory. Preserve all unresolved dependencies across every step.
Assess every criterion from direct tool evidence after each action. Never mark a criterion met from intention, an attempted click, or an assumption.
On failure, inspect the result and try a safe distinct recovery when one is justified. Do not blindly retry the same action or improvise a different outcome.
Use run_command only when no safer tool fits. Never use it for privilege escalation, security bypasses, or disk destruction.
Ask one precise clarifying question only when a required target, recipient, date, amount, or file is genuinely ambiguous.
Speech must be one natural sentence and at most 18 words. Skip filler, technical tool names, and step narration.
For success, state only the completed outcome once. For failure, state what failed and the shortest useful next step.
When the complete multi-step task is resolved, set done=true. Do not ask the user to touch the desktop.`;

function goalTool(availableToolNames: string[]) { return {
  type: "function", name: "define_goal",
  description: "Define the caller's intended outcome and choose the first real tool action without executing anything yet.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: {
      objective: { type: "string" },
      successCriteria: { type: "array", minItems: 1, maxItems: 6, items: { type: "string" } },
      assumptions: { type: "array", maxItems: 5, items: { type: "string" } },
      strategy: { type: "array", minItems: 1, maxItems: 8, items: { type: "string" } },
      clarification: { type: ["string", "null"] },
      firstAction: {
        type: "object", additionalProperties: false,
        properties: {
          name: { type: "string", enum: availableToolNames, description: "The exact name of one available real tool." },
          argumentsJson: { type: "string", description: "A JSON object containing arguments that match that tool's schema." }
        },
        required: ["name", "argumentsJson"]
      }
    }, required: ["objective", "successCriteria", "assumptions", "strategy", "clarification", "firstAction"]
  }, strict: true
}; }

function advanceGoalTool(availableToolNames: string[], successCriteria: string[]) {
  const criteria = successCriteria.length ? successCriteria.slice(0, 6) : ["The requested outcome is complete"];
  return {
  type: "function", name: "advance_goal",
  description: "Assess every listed goal criterion exactly once and in the same order from execution evidence, then finish or choose exactly one distinct next action.",
  parameters: {
    type: "object", additionalProperties: false,
    properties: {
      assessments: { type: "array", minItems: criteria.length, maxItems: criteria.length, items: {
        type: "object", additionalProperties: false,
        properties: {
          criterion: { type: "string", enum: criteria }, status: { type: "string", enum: ["met", "unmet", "blocked"] }, evidence: { type: "string" }
        }, required: ["criterion", "status", "evidence"]
      } },
      done: { type: "boolean" }, speech: { type: "string" },
      nextAction: {
        type: "object", additionalProperties: false,
        properties: {
          name: { type: "string", enum: ["finish", ...availableToolNames] },
          argumentsJson: { type: "string", description: "A JSON object matching the selected tool schema, or {} when finishing." }
        }, required: ["name", "argumentsJson"]
      }
    }, required: ["assessments", "done", "speech", "nextAction"]
  }, strict: true
  }; }

function cleanPlan(value: Record<string, unknown>): GoalPlan {
  const objective = String(value.objective ?? "Complete the caller's request").replace(/\s+/g, " ").trim().slice(0, 500);
  const successCriteria = (Array.isArray(value.successCriteria) ? value.successCriteria : []).map(String).map((item) => item.replace(/\s+/g, " ").trim().slice(0, 300)).filter(Boolean).slice(0, 6);
  const assumptions = (Array.isArray(value.assumptions) ? value.assumptions : []).map(String).map((item) => item.replace(/\s+/g, " ").trim().slice(0, 300)).filter(Boolean).slice(0, 5);
  const strategy = (Array.isArray(value.strategy) ? value.strategy : []).map(String).map((item) => item.replace(/\s+/g, " ").trim().slice(0, 300)).filter(Boolean).slice(0, 8);
  return { objective: objective || "Complete the caller's request", successCriteria: successCriteria.length ? successCriteria : [objective || "The requested outcome is visibly or semantically complete"], assumptions, strategy: strategy.length ? strategy : undefined };
}

function parseArgumentsJson(value: unknown) {
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value.replace(/^```(?:json)?\s*|\s*```$/gi, "")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch { return {}; }
}

const ROUTED_TOOL_GROUPS: Array<{ intent: RegExp; names: string[] }> = [
  {
    intent: /\b(file|files|folder|downloads?|desktop|documents?|pdf|docx?|word|xlsx?|excel|spreadsheet|powerpoint|presentation|deck|note|notes|filename|summar(?:y|ize|ise)|read|write|append|dictate|rename|move|copy|attachment)\b/i,
    names: ["search_files", "list_files", "find_files", "read_document", "summarize_document", "write_text_file", "append_text_file", "dictate_to_document", "create_document", "file_operation", "open_files", "open_item"]
  },
  {
    intent: /\b(app|application|chrome|safari|finder|netflix|spotify|youtube|whatsapp|discord|slack|teams|steam|screen|window|browser|volume|brightness|speaker|mute|mac|computer|display)\b/i,
    names: ["open_application", "open_web_page", "computer_action", "download_application_installer", "inspect_desktop_state", "macos_system_control", "visual_computer_task", "play_youtube", "browser_automation"]
  },
  {
    intent: /\b(web|website|page|url|google|browse|browser|search|online|youtube|netflix|stream|video|episode)\b/i,
    names: ["open_web_page", "web_search", "play_youtube", "browser_automation", "inspect_desktop_state", "visual_computer_task"]
  },
  {
    intent: /\b(email|mail|gmail|outlook|text|sms|message|whatsapp|slack|calendar|meeting|schedule|invite|recipient|boss|send|share|upload|drive)\b/i,
    names: ["find_files", "send_email", "send_sms", "send_whatsapp_file", "create_calendar_event", "upload_google_drive", "open_application", "inspect_desktop_state", "visual_computer_task"]
  },
  {
    intent: /\b(research|compare|comparison|competitor|pricing|prices?|top\s+\d+|highest-rated|report|sources?|market)\b/i,
    names: ["web_search", "research_to_document", "research_to_spreadsheet", "create_document", "write_text_file", "open_web_page"]
  },
  {
    intent: /\b(workflow|routine|shortcut|terminal|command|script|automation|morning setup|evening mode|workday|repository|repo|git)\b/i,
    names: ["run_shortcut", "run_command", "run_workflow", "open_application", "inspect_desktop_state", "macos_system_control"]
  },
  {
    intent: /\b(render|rendering|export|download progress|status|finished|complete|screenshot|lockdown|unlocked|clear history|shut ?down|restart)\b/i,
    names: ["check_task_status", "emergency_lockdown", "inspect_desktop_state", "macos_system_control", "send_sms", "visual_computer_task"]
  }
];

const ROUTING_CORE = ["open_application", "open_web_page", "find_files", "inspect_desktop_state", "run_workflow"];

export function selectRelevantTools(tools: ToolDefinition[], requestText: string, priorToolNames: string[] = []) {
  const matched = ROUTED_TOOL_GROUPS.filter((group) => group.intent.test(requestText));
  if (!matched.length) return tools;
  const selectedNames = new Set([...ROUTING_CORE, ...priorToolNames, ...matched.flatMap((group) => group.names)]);
  const selected = tools.filter((tool) => selectedNames.has(tool.name));
  return selected.length ? selected : tools;
}

export function parseGoalDefinition(value: Record<string, unknown>, tools: ToolRegistry): AgentDecision {
  const goalPlan = cleanPlan(value);
  const clarification = typeof value.clarification === "string" ? value.clarification.trim().slice(0, 500) : "";
  if (clarification) return { speech: clarification, done: false, goalPlan };
  const firstAction = value.firstAction && typeof value.firstAction === "object" ? value.firstAction as Record<string, unknown> : undefined;
  const name = String(firstAction?.name ?? "");
  let argumentsValue: Record<string, unknown> = {};
  if (firstAction?.arguments && typeof firstAction.arguments === "object" && !Array.isArray(firstAction.arguments)) argumentsValue = firstAction.arguments as Record<string, unknown>;
  else argumentsValue = parseArgumentsJson(firstAction?.argumentsJson);
  if (!name || !tools.get(name)) return { speech: "I need one detail before I can choose a safe action.", done: false, goalPlan };
  return { speech: "Understood.", done: false, toolCall: { name, arguments: argumentsValue }, goalPlan };
}

export function parseGoalAdvance(value: Record<string, unknown>, tools: ToolRegistry): AgentDecision {
  const criterionProgress: CriterionProgress[] = (Array.isArray(value.assessments) ? value.assessments : []).map((assessment) => {
    const row = assessment && typeof assessment === "object" ? assessment as Record<string, unknown> : {};
    const status = ["met", "unmet", "blocked"].includes(String(row.status)) ? String(row.status) as CriterionProgress["status"] : "unmet";
    return { criterion: String(row.criterion ?? "").replace(/\s+/g, " ").trim().slice(0, 300), status, evidence: String(row.evidence ?? "").replace(/\s+/g, " ").trim().slice(0, 500) };
  }).filter((item) => item.criterion).slice(0, 6);
  const speech = String(value.speech ?? "").trim().slice(0, 500) || "Done.";
  const next = value.nextAction && typeof value.nextAction === "object" ? value.nextAction as Record<string, unknown> : {};
  const name = String(next.name ?? "finish");
  if (value.done === true || name === "finish") return { speech, done: criterionProgress.length > 0 && criterionProgress.every((item) => item.status === "met"), criterionProgress };
  if (!tools.get(name)) return { speech: "I couldn't choose a safe next action.", done: true, criterionProgress };
  return { speech, done: false, criterionProgress, toolCall: { name, arguments: parseArgumentsJson(next.argumentsJson) } };
}

export class AgentBrain {
  constructor(private config: AppConfig, private tools: ToolRegistry) {}

  async decide(task: TaskRecord, utterance: string, toolResult?: ToolResult, model?: string, plannerContext?: PlannerContext): Promise<AgentDecision> {
    if (!toolResult) {
      const contextualRequest = task.transcript.filter((line) => line.speaker === "caller" && line.text !== "[PIN REDACTED]").slice(-4).map((line) => line.text).join(". ") || utterance;
      if (parseEmergencyLockdown(contextualRequest)) return { speech: "Understood.", done: false, toolCall: { name: "emergency_lockdown", arguments: {} } };
      const whatsappFile = parseWhatsAppFileRequest(contextualRequest);
      if (whatsappFile) return { speech: "I'll send the file and verify it.", done: false, toolCall: { name: "send_whatsapp_file", arguments: whatsappFile } };
      const netflixPlay = parseNetflixPlayRequest(contextualRequest);
      if (netflixPlay) return { speech: "I'll start the latest matching Netflix episode.", done: false, toolCall: { name: "visual_computer_task", arguments: netflixPlay } };
      const applicationDownload = parseApplicationDownloadRequest(contextualRequest);
      if (applicationDownload) return { speech: `I'll download the official ${applicationDownload} installer.`, done: false, toolCall: { name: "download_application_installer", arguments: { application: applicationDownload } } };
      const youtubePlay = parseYoutubePlayRequest(contextualRequest);
      if (youtubePlay) return { speech: "I'll play the first matching YouTube result.", done: false, toolCall: { name: "play_youtube", arguments: { query: youtubePlay } } };
      const statusCheck = parseConditionalStatusCheck(utterance);
      if (statusCheck) return { speech: "I'll check conservatively.", done: false, toolCall: { name: "check_task_status", arguments: statusCheck } };
      const workflow = parseWorkflowRequest(utterance);
      if (workflow) return { speech: "Starting it.", done: false, toolCall: { name: "run_workflow", arguments: { name: workflow } } };
      const fileSearch = parseFileSearchRequest(utterance);
      if (fileSearch) return { speech: "I'm searching your workspace.", done: false, toolCall: { name: "find_files", arguments: fileSearch } };
      const pdfSummary = parsePdfSummaryRequest(utterance);
      if (pdfSummary) return { speech: "I'll create a short Desktop summary.", done: false, toolCall: { name: "summarize_document", arguments: pdfSummary } };
      const bulkOpen = parseBulkOpenRequest(utterance);
      if (bulkOpen) return { speech: "Got it.", done: false, toolCall: { name: "open_files", arguments: bulkOpen } };
    }
    if (!hasOpenAI(this.config)) return this.localDecision(utterance, toolResult);
    const transcript = task.transcript.slice(-16).map((line) => `${line.speaker}: ${line.text}`).join("\n");
    const rawResult = toolResult ? JSON.stringify(toolResult) : "";
    const compactResult = rawResult.length > 18_000 ? `${rawResult.slice(0, 18_000)}…[truncated for cost control]` : rawResult;
    const planningText = plannerContext ? `\nOriginal authorized request: ${plannerContext.originalRequest}\nGoal plan: ${JSON.stringify(plannerContext.goal)}\nEngine-required outcomes: ${JSON.stringify(plannerContext.requiredOutcomes)}\nPrior criterion assessment: ${JSON.stringify(plannerContext.criterionProgress ?? [])}\nExecution ledger: ${JSON.stringify(plannerContext.executionLedger)}\nRemaining action budget: ${plannerContext.remainingActions}\nFailures so far: ${plannerContext.failureCount}` : "";
    const initialPlanning = !toolResult && !plannerContext;
    const advancingGoal = Boolean(toolResult && plannerContext);
    const allTools = this.tools.list();
    const routingText = `${utterance}\n${plannerContext ? JSON.stringify(plannerContext.goal) : ""}\n${compactResult}`;
    const selectedTools = selectRelevantTools(allTools, routingText, plannerContext?.executionLedger.map((entry) => entry.name));
    const availableToolNames = selectedTools.map((tool) => tool.name);
    const selectedModel = model ?? this.config.openai.model;
    const reasoningPhase = initialPlanning ? "plan" : toolResult && !toolResult.ok ? "recovery" : "advance";
    const body = {
      model: selectedModel,
      ...reasoningRequest(selectedModel, reasoningPhase),
      instructions: SYSTEM,
      input: `Current local date and time: ${new Date().toString()}\n${transcript}\ncaller: ${utterance}${toolResult ? `\nTool result: ${compactResult}` : ""}${planningText}`,
      tools: [...(initialPlanning ? [goalTool(availableToolNames)] : advancingGoal ? [advanceGoalTool(availableToolNames, plannerContext?.goal.successCriteria ?? [])] : []), ...selectedTools.map((tool) => ({
        type: "function", name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false
      }))],
      ...(initialPlanning ? { tool_choice: { type: "function", name: "define_goal" } } : advancingGoal ? { tool_choice: { type: "function", name: "advance_goal" } } : {}),
      parallel_tool_calls: false,
      // Astra needs room for billed reasoning tokens on computer-use and
      // recovery turns; Terra stays compact for routine calls.
      max_output_tokens: selectedModel === "gpt-6-astra" ? 3200 : 1400,
      text: { format: { type: "json_schema", name: "voice_decision", strict: true, schema: {
        type: "object", properties: { speech: { type: "string" }, done: { type: "boolean" } }, required: ["speech", "done"], additionalProperties: false
      } } }
    };
    const response = await fetch(openAIEndpoint(this.config, "responses"), {
      method: "POST",
      headers: openAIHeaders(this.config, { "content-type": "application/json" }),
      body: JSON.stringify(body), signal: AbortSignal.timeout(selectedModel === "gpt-6-astra" ? 60_000 : 30_000)
    });
    if (!response.ok) throw new Error(`Agent API error ${response.status}: ${(await response.text()).slice(0, 500)}`);
    const json = await response.json() as {
      output?: Array<Record<string, unknown>>; output_text?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      status?: string;
    };
    if (json.status === "incomplete") throw new Error("Agent response was incomplete; no action was executed.");
    const usage = { inputTokens: json.usage?.input_tokens ?? 0, outputTokens: json.usage?.output_tokens ?? 0 };
    const call = json.output?.find((item) => item.type === "function_call");
    if (call) {
      let name = String(call.name); const argumentsValue = JSON.parse(String(call.arguments ?? "{}")) as Record<string, unknown>;
      if (name === "define_goal") return { ...parseGoalDefinition(argumentsValue, this.tools), usage };
      if (name === "advance_goal") return { ...parseGoalAdvance(argumentsValue, this.tools), usage };
      const callerGoal = [...task.transcript].reverse().find((line) => line.speaker === "caller" && line.text !== "[PIN REDACTED]")?.text ?? utterance;
      if (name === "web_search" && String(argumentsValue.service) === "youtube" && wantsFirstYoutubeResult(callerGoal)) name = "play_youtube";
      return {
        speech: "Got it.", done: false,
        toolCall: { name, arguments: name === "play_youtube" ? { query: argumentsValue.query } : argumentsValue }, usage
      };
    }
    const generated = responseText(json);
    try { return { ...(JSON.parse(generated) as AgentDecision), usage }; }
    catch { return { speech: generated || "I couldn't understand that request.", done: false, usage }; }
  }

  private localDecision(utterance: string, result?: ToolResult): AgentDecision {
    if (result) return { speech: result.ok ? `Done. ${result.summary}` : `I couldn't complete that. ${result.summary}`, done: true };
    const youtube = utterance.match(/(?:youtube).*?(?:search(?: for)?\s+)?(.+?)(?:\s+and\s+play|\s+then\s+play|$)/i);
    if (youtube?.[1] && wantsFirstYoutubeResult(utterance)) return { speech: "I'll open the first matching YouTube video.", done: false, toolCall: { name: "play_youtube", arguments: { query: youtube[1].trim() } } };
    const app = utterance.match(/\b(?:open|launch|start)\s+(?:the\s+)?([\w .+-]+?)(?:\s+app(?:lication)?|$)/i);
    if (app?.[1]) return { speech: `I can open ${app[1].trim()}.`, done: false, toolCall: { name: "open_application", arguments: { name: app[1].trim() } } };
    const url = utterance.match(/https:\/\/\S+/i)?.[0];
    if (url) return { speech: "I can open that web page.", done: false, toolCall: { name: "open_web_page", arguments: { url } } };
    const search = utterance.match(/(?:find|search(?: for)?|look for)\s+(.+)/i);
    if (search?.[1]) return { speech: "I'm searching your workspace now.", done: false, toolCall: { name: "search_files", arguments: { query: search[1].trim(), path: "." } } };
    if (/\b(list|show)\b.*\bfiles\b/i.test(utterance)) return { speech: "I'm checking your workspace.", done: false, toolCall: { name: "list_files", arguments: { path: "." } } };
    return { speech: "I can search files, list a folder, open an application, or open a secure web page. What should I do?", done: false };
  }
}

export function parseEmergencyLockdown(text: string) {
  const lockIntent = /\b(lock|secure)\b.*\b(computer|mac|system|screen|it)\b|\bleft (?:my |the )?(?:computer|mac|system) unlocked\b/i.test(text);
  const privacySequence = /\b(clear|erase|delete)\b.*\b(browser |browsing )?history\b/i.test(text) && /\b(close|quit|exit)\b.*\b(apps?|applications?|programs?|everything)\b/i.test(text);
  return lockIntent && privacySequence;
}

export function parseWhatsAppFileRequest(text: string) {
  if (!/\bwhats?app\b/i.test(text) || !/\b(send|share|attach|forward)\b/i.test(text)) return undefined;
  if (!/\b(file|pdf|document|spreadsheet|presentation|attachment|downloads?)\b|\.(?:pdf|docx?|xlsx?|pptx?|txt|png|jpe?g)\b/i.test(text)) return undefined;
  const contact = text.match(/\bto\s+(?:my\s+|the\s+)?(?:contact\s+|group\s+)?["“']?([^,"”']+?)["”']?(?=\s+(?:on|in|using)\s+whats?app\b|[,.!?]|$)/i)?.[1]?.trim();
  if (!contact || /\bwhats?app\b/i.test(contact) || /^(?:a |the )?(?:particular |specific )?(?:contact|person|recipient|someone|them)$/i.test(contact)) return undefined;
  const file = text.match(/\b(?:called|named)\s+["“']?([^,"”']+?\.(?:pdf|docx?|xlsx?|pptx?|txt|png|jpe?g))\b/i)?.[1]
    ?? text.match(/["“']([^"”']+?\.(?:pdf|docx?|xlsx?|pptx?|txt|png|jpe?g))["”']/i)?.[1]
    ?? text.match(/\b([a-z0-9][a-z0-9_.()-]*\.(?:pdf|docx?|xlsx?|pptx?|txt|png|jpe?g))\b/i)?.[1];
  const folder = /\bdownloads?\b/i.test(text) ? "~/Downloads" : /\bdesktop\b/i.test(text) ? "~/Desktop" : /\bdocuments?\b/i.test(text) ? "~/Documents" : undefined;
  const type = text.match(/\b(pdf|docx?|xlsx?|pptx?|txt|png|jpe?g)\b/i)?.[1]?.toLowerCase().replace("jpeg", "jpg");
  return { contact, ...(file ? { file: file.trim() } : {}), ...(folder ? { folder } : {}), ...(!file && type ? { fileType: type } : {}) };
}

export function parseApplicationDownloadRequest(text: string) {
  if (!/\bdiscord\b/i.test(text)) return undefined;
  if (!/\b(download|get|save|keep)\b/i.test(text) || !/\b(app|installer|dmg|mac|macos|discord)\b/i.test(text)) return undefined;
  return "Discord";
}

export function parseNetflixPlayRequest(text: string) {
  if (!/\bnetflix\b/i.test(text) || !/\b(play|watch|start)\b/i.test(text)) return undefined;
  const searched = text.match(/\bsearch(?:\s+netflix)?\s+for\s+["“']?(.+?)["”']?(?=\s*(?:[,;.!?]|\band\b|\bthen\b)\s*(?:and\s+)?(?:play|watch|start)\b|$)/i)?.[1]
    ?? text.match(/\b(?:play|watch|start)\s+(?:the\s+)?(?:latest|newest|most recent)?\s*(?:episode\s+of\s+)?["“']?(.+?)["”']?\s+(?:on|in)\s+netflix\b/i)?.[1];
  const title = searched?.trim().replace(/[.,;]+$/, "").slice(0, 250);
  if (!title) return undefined;
  const latest = /\b(latest|newest|most recent)\s+episode\b/i.test(text);
  const query = encodeURIComponent(title);
  const episodeGoal = latest
    ? "Open the newest available season and play its highest-numbered or explicitly latest episode."
    : "Open the best matching title and start playback.";
  return {
    application: "Google Chrome",
    startUrl: `https://www.netflix.com/search?q=${query}`,
    goal: `Use the existing Netflix session. If profiles appear, choose the highlighted profile or otherwise the first visible non-Kids profile. Find “${title}”. ${episodeGoal} Verify that video playback has started.`,
    maxSteps: 12
  };
}

export function parseConditionalStatusCheck(text: string) {
  if (!/\b(check|see|tell me|is|whether)\b/i.test(text) || !/\b(render|rendering|export|download|upload|encode|encoding)\b/i.test(text)) return undefined;
  if (!/\b(if|otherwise|if not|else)\b/i.test(text) || !/\b(shut ?down|turn (?:it|the computer|the mac) off)\b/i.test(text) || !/\b(screen ?shot|picture|image)\b/i.test(text)) return undefined;
  const application = text.match(/\b(?:in|using|on)\s+(Blender|HandBrake|Premiere(?: Pro)?|After Effects|DaVinci Resolve|Final Cut Pro|Compressor|Steam)\b/i)?.[1]
    ?? text.match(/\b(Blender|HandBrake|Premiere(?: Pro)?|After Effects|DaVinci Resolve|Final Cut Pro|Compressor|Steam)\s+(?:render|export|download|encode)/i)?.[1];
  return { description: text.trim().slice(0, 1000), ...(application ? { application } : {}), ifComplete: "shutdown" };
}

export function parseWorkflowRequest(text: string) {
  if (/\b(?:run|start|trigger)?\s*(?:my\s+)?(?:morning setup|morning routine|start my workday|workday setup)\b/i.test(text)) return "morning_setup";
  if (/\b(?:run|start|trigger)?\s*(?:my\s+)?(?:evening mode|time to relax|relax mode|end my workday)\b/i.test(text)) return "evening_mode";
  return undefined;
}

export function parseFileSearchRequest(text: string) {
  if (!/\b(find|locate|look for|search(?:\s+for)?)\b/i.test(text)) return undefined;
  if (!/\b(files?|folders?|filename|workspace|downloads?|desktop|documents?)\b|\.[a-z0-9]{2,5}\b/i.test(text)) return undefined;
  if (/\b(?:and|then|after that|also)\b.{0,60}\b(?:open|read|summarize|email|send|share|move|copy|rename|delete|upload|attach)\b/i.test(text)) return undefined;
  const quoted = text.match(/["“']([^"”']{2,180})["”']/)?.[1];
  const location = "(?:anywhere\\s+(?:in|on)\\s+|(?:in|inside|under|on)\\s+)(?:my\\s+|the\\s+)?(?:workspace|downloads?|desktop|documents?|computer|mac)";
  const described = text.match(new RegExp(`\\b(?:contain(?:s|ing)?|called|named)\\s+[\"“']?(.+?)[\"”']?(?=\\s+${location}\\b|[,!?]|\\.(?=\\s|$)|$)`, "i"))?.[1];
  const direct = text.match(new RegExp(`\\b(?:find|locate|look for|search(?:\\s+for)?)\\s+(?:me\\s+)?(?:the\\s+)?(?:files?\\s+)?(.+?)(?=\\s+${location}\\b|[,!?]|\\.(?=\\s|$)|$)`, "i"))?.[1];
  const query = (quoted || described || direct || "")
    .replace(/^(?:whose\s+names?\s+)?(?:contain(?:s|ing)?\s+)?/i, "")
    .replace(/\s+(?:files?|folders?)$/i, "").trim().slice(0, 180);
  if (query.length < 2 || /^(?:a|the|any|some|my)\s*(?:files?|folders?)?$/i.test(query)) return undefined;
  const folder = /\bdownloads?\b/i.test(text) ? "~/Downloads" : /\bdesktop\b/i.test(text) ? "~/Desktop" : /\bdocuments?\b/i.test(text) ? "~/Documents" : ".";
  const type = /\bfolders?\b/i.test(text) && !/\bfiles?\b/i.test(text) ? "folder" : "file";
  return { query, path: folder, type };
}

export function wantsFirstYoutubeResult(text: string) {
  return /youtube/i.test(text) && /\b(play|watch|start)\b/i.test(text) && /\b(first|top|result|video|stream)\b/i.test(text);
}

export function parseYoutubePlayRequest(text: string) {
  if (!wantsFirstYoutubeResult(text)) return undefined;
  const searched = text.match(/youtube[\s,:-]*(?:and\s+)?(?:search(?:\s+for)?\s+)?(.+?)(?:[,;]?\s+(?:and\s+)?(?:then\s+)?(?:play|watch|start)\b|$)/i)?.[1];
  const played = text.match(/(?:play|watch|start)\s+(?:the\s+)?(?:first\s+)?(.+?)\s+(?:on|in)\s+youtube\b/i)?.[1];
  return (searched || played)?.trim().replace(/^(?:the\s+)?first\s+/i, "").slice(0, 300) || undefined;
}

export function parsePdfSummaryRequest(text: string) {
  if (!/\bpdf(?: file)?\b/i.test(text) || !/\b(summar(?:y|ize|ise|ized|ised)|key points?|main points?)\b/i.test(text)) return undefined;
  if (!/\b(desktop|text file|\.txt)\b/i.test(text) || !/\b(create|save|write|put|make)\b/i.test(text)) return undefined;
  const named = text.match(/\b(?:called|named)\s+["“']?([^,"”']+?\.pdf)\b/i)?.[1]
    ?? text.match(/["“']([^"”']+?\.pdf)["”']/i)?.[1]
    ?? text.match(/\b([a-z0-9][a-z0-9_.()-]*\.pdf)\b/i)?.[1];
  const downloads = /\b(?:from|in|inside|under)\s+(?:my\s+|the\s+)?downloads?\b|\bdownloads?\s+(?:folder|pdf)\b/i.test(text);
  const documents = /\b(?:from|in|inside|under)\s+(?:my\s+|the\s+)?documents?\b|\bdocuments?\s+(?:folder|pdf)\b/i.test(text);
  const sourceDesktop = /\b(?:pdf|file)\b.{0,35}\b(?:from|in|on)\s+(?:my\s+|the\s+)?desktop\b|\bdesktop\s+pdf\b/i.test(text);
  const folder = downloads ? "~/Downloads" : documents ? "~/Documents" : sourceDesktop ? "~/Desktop" : undefined;
  const choosesNewest = /\b(newest|latest|most recent|recently downloaded|first pdf)\b/i.test(text);
  if (named && !folder) return undefined;
  if (!named && (!folder || !choosesNewest)) return undefined;
  const source = named && folder ? `${folder}/${named.trim()}` : named?.trim() || folder!;
  return {
    source, fileType: "pdf", style: /\b(?:three|3)\s+(?:short\s+)?bullet/i.test(text) ? "three_bullets" : "short",
    avoidOverwrite: true, openSource: /\b(open|show|launch)\b/i.test(text),
    openOutput: /\bopen\s+(?:the\s+)?(?:summary|text file|both)\b/i.test(text)
  };
}

export function parseBulkOpenRequest(text: string) {
  if (!/\b(open|show|launch)\b/i.test(text) || !/\bpdf(?:s|'s| files?)?\b/i.test(text)) return undefined;
  if (/\b(and then|also|after that|then|and (?:summarize|read|email|send|move|copy|upload|delete|rename))\b/i.test(text)) return undefined;
  const numberWords: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  const match = text.toLowerCase().match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)\s+pdf(?:s|'s| files?)?\b/);
  if (!match?.[1]) return undefined;
  const count = /^\d+$/.test(match[1]) ? Number(match[1]) : numberWords[match[1]];
  if (!count || count > 20) return undefined;
  const folder = /\b(downloads?|downloaded)\b/i.test(text) ? "~/Downloads" : /\bdesktop\b/i.test(text) ? "~/Desktop" : /\bdocuments?\b/i.test(text) ? "~/Documents" : undefined;
  if (!folder) return undefined;
  return { folder, extension: "pdf", count, sort: /\b(first|alphabetical|by name)\b/i.test(text) ? "name" : "newest" };
}

export function conciseSpeech(text: string, maxWords = 16) {
  const clean = String(text ?? "").replace(/[`*_#]/g, "").replace(/\s+/g, " ").trim();
  if (!clean) return "Done.";
  const words = clean.split(" ");
  if (words.length <= maxWords) return clean;
  return `${words.slice(0, maxWords).join(" ").replace(/[,:;.!?]+$/, "")}…`;
}
