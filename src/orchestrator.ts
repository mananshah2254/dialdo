import { randomUUID } from "node:crypto";
import path from "node:path";
import type { AgentBrain } from "./agent.js";
import { conciseSpeech } from "./agent.js";
import type { AppConfig } from "./config.js";
import type { Notifier } from "./notifier.js";
import type { ToolRegistry } from "./plugins/registry.js";
import type { SecurityPolicy } from "./security.js";
import type { TaskStore } from "./store.js";
import type { AgentDecision, CriterionProgress, ExecutionRecord, GoalPlan, PlannerContext, TaskRecord, ToolResult } from "./types.js";
import type { UserProfile } from "./types.js";
import { addUsage } from "./cost.js";
import { compactResultEvidence, completionAudit, effectsForToolResult, requiredOutcomesForRequest } from "./completion.js";
import { isUserModel } from "./models.js";

type ExecutedAction = { name: string; input: Record<string, unknown> };
type ProgressCallback = (speech: string) => Promise<void>;
const CONFIRMATION_TTL_MS = 2 * 60_000;
const MAX_ACTIONS = 12;
const MAX_FAILURES = 3;
const MAX_REPEAT_REPLANS = 2;

function normalizedQuery(value: unknown) {
  return String(value ?? "").toLowerCase().replace(/site:youtube\.com/g, " ").replace(/\byoutube\b/g, " ").replace(/[^a-z0-9]+/g, " ").split(/\s+/)
    .filter((word) => word && !["the", "a", "on", "for", "live"].includes(word)).map((word) => word.length > 4 && word.endsWith("s") ? word.slice(0, -1) : word).sort().join(" ");
}

export function actionFingerprint(action: ExecutedAction) {
  if (action.name === "web_search") return `web_search:${String(action.input.service)}:${normalizedQuery(action.input.query)}`;
  const stable = Object.entries(action.input).sort(([a], [b]) => a.localeCompare(b));
  return `${action.name}:${JSON.stringify(Object.fromEntries(stable))}`;
}

function shortValue(value: unknown, fallback = "that") {
  const text = String(value ?? "").trim(); return text ? text.slice(0, 80) : fallback;
}

export function describeAction(name: string, input: Record<string, unknown>) {
  if (name === "play_youtube") return `play the first YouTube result for “${shortValue(input.query)}”`;
  if (name === "web_search") return `open one ${shortValue(input.service, "web")} search for “${shortValue(input.query)}”`;
  if (name === "open_application") return `open ${shortValue(input.name, "the application")}`;
  if (name === "download_application_installer") return `download the official ${shortValue(input.application, "application")} Mac installer to Downloads`;
  if (name === "open_files") return `open ${shortValue(input.count, "the requested")} ${shortValue(input.extension, "matching").toUpperCase()} files from ${path.basename(shortValue(input.folder, "the folder"))}`;
  if (name === "open_web_page") { try { return `open ${new URL(String(input.url)).hostname}`; } catch { return "open that web page"; } }
  if (name === "open_item") return `open ${path.basename(shortValue(input.target))}`;
  if (name === "send_email") return `send an email to ${shortValue(input.to, "the recipient")}`;
  if (name === "send_sms") return `text ${shortValue(input.to, "your phone")}`;
  if (name === "send_whatsapp_file") return `send ${path.basename(shortValue(input.file, "the requested file"))} to ${shortValue(input.contact, "the WhatsApp contact")}`;
  if (name === "create_calendar_event") return `create “${shortValue(input.summary, "the event")}" on your calendar`;
  if (name === "upload_google_drive") return `upload ${path.basename(shortValue(input.path))} to Google Drive`;
  if (name === "summarize_document") return input.openSource || input.openOutput
    ? `read ${path.basename(shortValue(input.source, "the document"))}, create a new Desktop summary, and open the requested files`
    : `summarize ${path.basename(shortValue(input.source, "the document"))} and save a new text file`;
  if (name === "research_to_document") return `research “${shortValue(input.request)}” and save the report`;
  if (name === "research_to_spreadsheet") return `research “${shortValue(input.request)}” and create ${path.basename(shortValue(input.output, "the spreadsheet"))}`;
  if (name === "create_document" || name === "write_text_file" || name === "append_text_file" || name === "dictate_to_document") return `update ${path.basename(shortValue(input.path, "the file"))}`;
  if (name === "file_operation") return `${shortValue(input.action, "change")} ${path.basename(shortValue(input.source, "the file"))}`;
  if (name === "macos_system_control") return `${shortValue(input.action).replaceAll("_", " ")} on this Mac`;
  if (name === "emergency_lockdown") return "quit visible apps, clear supported browser history, and lock this Mac immediately";
  if (name === "check_task_status") return `inspect ${shortValue(input.description, "the running task")}, shut down only if visibly complete, or text a screenshot`;
  if (name === "run_shortcut") return `run your “${shortValue(input.name, "shortcut")}” shortcut`;
  if (name === "run_workflow") return `run your “${shortValue(input.name, "workflow")}” workflow`;
  if (name === "browser_automation") { try { return `interact with ${new URL(String(input.url)).hostname}`; } catch { return "interact with that webpage"; } }
  if (name === "visual_computer_task") return `control the visible screen to ${shortValue(input.goal)}`;
  if (name === "run_command") return `run ${path.basename(shortValue(input.command, "the command"))}`;
  return `run ${name.replaceAll("_", " ")}`;
}

function taskConfirmationPrompt(task: TaskRecord, plan: GoalPlan | undefined, name: string, input: Record<string, unknown>) {
  const objective = (plan?.objective || fallbackGoal(task).objective || describeAction(name, input)).trim();
  return `Confirm ${conciseSpeech(objective, 8)}? Say yes or cancel.`;
}

async function finishWithDelayedProgress(execution: Promise<string>, onProgress: ProgressCallback, delayMs = 900) {
  let progress: Promise<void> | undefined;
  const timer = setTimeout(() => { progress = onProgress("Working.").catch(() => undefined); }, delayMs);
  try {
    const reply = await execution;
    clearTimeout(timer);
    if (progress) await progress;
    return reply;
  } catch (error) {
    clearTimeout(timer);
    if (progress) await progress;
    throw error;
  }
}

function completionSpeech(speech: string) {
  const concise = conciseSpeech(speech);
  return /^done\b/i.test(concise) ? concise : conciseSpeech(`Done. ${concise}`);
}

function isNoSpeech(text: string) { return !text.trim() || /^\[?(noise|silence|inaudible|music)\]?\.?$/i.test(text.trim()); }

function fallbackGoal(task: TaskRecord): GoalPlan {
  const objective = originalTaskRequest(task);
  return { objective, successCriteria: [`The requested outcome is complete: ${objective}`], assumptions: [] };
}

function originalTaskRequest(task: TaskRecord) {
  return [...task.transcript].reverse().find((line) =>
    line.speaker === "caller" &&
    line.text !== "[PIN REDACTED]" &&
    !/^(confirm|confirmed|yes|cancel|never\s*mind)[.! ]*$/i.test(line.text.trim())
  )?.text || task.title || "Complete the requested task";
}

function plannerContext(goal: GoalPlan, originalRequest: string, history: ExecutionRecord[], failureCount: number, criterionProgress: CriterionProgress[] = []): PlannerContext {
  return {
    goal, originalRequest,
    requiredOutcomes: requiredOutcomesForRequest(`${originalRequest}\n${goal.objective}\n${goal.successCriteria.join("\n")}`),
    executionLedger: history,
    remainingActions: Math.max(0, MAX_ACTIONS - history.length),
    failureCount,
    criterionProgress
  };
}

function recoveryModel(model: string, config: AppConfig, recoveryNeeded: boolean) {
  return recoveryNeeded ? config.openai.recoveryModel : model;
}

export function initialPlanningModel(utterance: string, model: string, config: AppConfig) {
  const effective = isUserModel(model) ? model : config.openai.model;
  const actionVerbs = utterance.match(/\b(open|find|search|read|summarize|create|save|write|send|email|message|schedule|download|upload|play|close|clear|lock|check|run|launch|move|copy|rename)\b/gi) ?? [];
  const chained = actionVerbs.length >= 2 && /\b(and|then|after|before|if|otherwise|else|also|with|from|to)\b/i.test(utterance);
  const complex = chained || /\b(attach|workflow|research|compare|summarize|latest episode|progress bar|if not|otherwise)\b/i.test(utterance);
  if (!complex || effective === config.openai.computerModel) return effective;
  return config.openai.computerModel;
}

function confirmsReversibleRestatement(utterance: string, pending: { name: string; arguments: Record<string, unknown>; plan?: GoalPlan }) {
  const description = `${pending.plan?.objective ?? ""} ${JSON.stringify(pending.arguments)}`.toLowerCase();
  if (!/\b(netflix|youtube|spotify|play|watch|video|episode|music)\b/.test(description)) return false;
  if (/\b(delete|erase|clear history|send|email|message|purchase|buy|install|shutdown|shut down|lock|password|payment)\b/.test(description)) return false;
  const ignored = new Set(["the", "a", "an", "to", "in", "on", "and", "for", "latest", "episode", "video", "play", "watch", "open", "chrome"]);
  const tokens = utterance.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/).filter((token) => token && !ignored.has(token));
  if (tokens.length === 0 || tokens.length > 8) return false;
  const objectiveTokens = new Set(description.replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((token) => token.length > 2 && !ignored.has(token)));
  return tokens.filter((token) => objectiveTokens.has(token)).length >= Math.min(2, tokens.length);
}

function mergeCriterionProgress(goal: GoalPlan, previous: CriterionProgress[], next: CriterionProgress[] = []) {
  if (previous.length === 0 && next.length === 0) return [];
  if (next.length === 0) return previous;
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return goal.successCriteria.map((criterion, index): CriterionProgress => {
    const exactNext = next.find((item) => normalize(item.criterion) === normalize(criterion));
    const positionalNext = next.length === goal.successCriteria.length ? next[index] : undefined;
    const prior = previous.find((item) => normalize(item.criterion) === normalize(criterion));
    const assessment = exactNext ?? positionalNext ?? prior;
    return assessment
      ? { criterion, status: assessment.status, evidence: assessment.evidence }
      : { criterion, status: "unmet", evidence: "No direct completion evidence has been recorded yet." };
  });
}

export class Orchestrator {
  private activeToolOwners = new Map<string, string>();
  private authorizedTasks = new Map<string, { objective: string; createdAt: number }>();
  private pending = new Map<string, {
    name: string;
    arguments: Record<string, unknown>;
    step: number;
    history: ExecutionRecord[];
    plan?: GoalPlan;
    failureCount: number;
    criterionProgress: CriterionProgress[];
    createdAt: number;
  }>();

  constructor(
    private config: AppConfig, private store: TaskStore, private tools: ToolRegistry,
    private policy: SecurityPolicy, private brain: AgentBrain, private notifier: Notifier
  ) {}

  async start(callSid: string, caller: string, calledNumber = "") {
    const now = new Date().toISOString();
    const user = this.store.getUserByPhone(calledNumber);
    const legacy = !this.config.production && this.store.listUsers().length === 0;
    const allowed = user ? this.policy.callerAllowed(caller, user) : legacy && this.policy.callerAllowed(caller);
    const authenticating = allowed && this.policy.pinRequired(user);
    const task: TaskRecord = {
      id: randomUUID(), callSid, caller, createdAt: now, updatedAt: now,
      status: authenticating ? "authenticating" : "listening", title: "New voice request", transcript: [],
      authenticated: allowed && !authenticating, userId: user?.id, calledNumber
    };
    await this.store.put(task);
    this.store.audit(task.id, "call_started", { caller, calledNumber, userId: user?.id, allowed, pinRequired: authenticating });
    return task;
  }

  async handle(task: TaskRecord, utterance: string, onProgress?: ProgressCallback): Promise<string> {
    const user = task.userId ? this.store.getUser(task.userId) : undefined;
    const legacy = !this.config.production && this.store.listUsers().length === 0;
    if (!user && !legacy) return this.finish(task, "denied", "This phone number is not assigned to an active user.");
    if (!(user ? this.policy.callerAllowed(task.caller, user) : this.policy.callerAllowed(task.caller))) {
      return this.finish(task, "denied", "This caller isn't authorized.");
    }
    if (isNoSpeech(utterance)) return this.speak(task, "I didn't catch that. Try once more.");
    if (!task.authenticated && this.policy.pinRequired(user)) {
      task.transcript.push({ at: new Date().toISOString(), speaker: "caller", text: "[PIN REDACTED]", final: true });
      if ((task.authAttempts ?? 0) >= 3) return this.finish(task, "denied", "Too many PIN attempts. Please call again.");
      if (!this.policy.pinMatches(utterance, user)) {
        task.authAttempts = (task.authAttempts ?? 0) + 1;
        this.store.audit(task.id, "authentication_failed", { attempt: task.authAttempts });
        if (task.authAttempts >= 3) return this.finish(task, "denied", "Too many PIN attempts. Please call again.");
        task.status = "authenticating";
        return this.speak(task, "That PIN wasn't right. Try again.");
      }
      task.authenticated = true;
      task.authAttempts = 0;
      task.status = "listening";
      this.store.audit(task.id, "authentication_succeeded", {});
      return this.speak(task, "You're verified. What can I do?");
    }
    task.transcript.push({ at: new Date().toISOString(), speaker: "caller", text: utterance, final: true });

    const pending = this.pending.get(task.id);
    if (pending) {
      if (Date.now() - pending.createdAt > CONFIRMATION_TTL_MS) {
        this.pending.delete(task.id); task.status = "listening";
        this.store.audit(task.id, "confirmation_expired", { name: pending.name });
        return this.speak(task, "That confirmation expired. Tell me the task again.");
      }
      if (this.policy.denialMatches(utterance)) {
        this.pending.delete(task.id);
        this.authorizedTasks.delete(task.id);
        task.status = "denied";
        this.store.audit(task.id, "task_cancelled", { objective: pending.plan?.objective ?? fallbackGoal(task).objective });
        return this.speak(task, "Cancelled. Nothing changed.");
      }
      const inferredRestatement = confirmsReversibleRestatement(utterance, pending);
      if (this.policy.confirmationMatches(utterance) || inferredRestatement) {
        this.pending.delete(task.id);
        const objective = pending.plan?.objective ?? fallbackGoal(task).objective;
        this.authorizedTasks.set(task.id, { objective, createdAt: Date.now() });
        this.store.audit(task.id, "task_authorized", { objective, firstTool: pending.name, inferredRestatement });
        const execution = this.execute(task, pending.name, pending.arguments, user, pending.step, pending.history, pending.plan, pending.failureCount, pending.criterionProgress);
        if (!onProgress) return execution;
        return finishWithDelayedProgress(execution, onProgress);
      }
      if (!this.policy.supersedesPending(utterance)) return this.speak(task, taskConfirmationPrompt(task, pending.plan, pending.name, pending.arguments));
      this.pending.delete(task.id); task.status = "listening";
      // A caller replaced the unapproved request; classify the new request
      // afresh instead of inheriting the previous task's model.
      task.executionModel = undefined;
      this.store.audit(task.id, "tool_superseded", { name: pending.name });
    }

    if (task.status === "awaiting_confirmation") {
      task.status = "listening";
      return this.speak(task, "That approval expired. Tell me the task again.");
    }
    if (/^(thanks|thank you|perfect|great)[.! ]*$/i.test(utterance.trim())) return this.speak(task, "You're welcome.");
    if (/^(hello|hi|hey|are you there)[?!. ]*$/i.test(utterance.trim())) return this.speak(task, "I'm here. What do you need?");
    if (/^(help|what can you do)[?!. ]*$/i.test(utterance.trim())) return this.speak(task, "I can handle files, apps, web tasks, messages, meetings, documents, and Mac controls.");
    if (/^(cancel|never\s*mind|hang\s*up|end (?:the )?call|goodbye|bye)[?!. ]*$/i.test(utterance.trim())) return this.finish(task, "denied", "Okay, ending the call.");
    if (/^(repeat|say that again)[?!. ]*$/i.test(utterance.trim())) {
      const previous = [...task.transcript].reverse().find((line) => line.speaker === "agent")?.text;
      return this.speak(task, previous || "There's nothing to repeat yet.");
    }
    if (/\b(status|did it work|what happened)\b/i.test(utterance) && task.result) return this.speak(task, task.result.summary);

    try {
      const preferredModel = task.executionModel ?? initialPlanningModel("", user?.model ?? this.config.openai.model, this.config);
      const model = task.executionModel ?? initialPlanningModel(utterance, preferredModel, this.config);
      task.executionModel = model;
      if (model !== preferredModel) this.store.audit(task.id, "planner_escalated", { reason: "chained_request", from: preferredModel, to: model });
      const decision = await this.brain.decide(task, utterance, undefined, model);
      task.usage = addUsage(task.usage, decision.usage, model);
      if (decision.goalPlan) {
        this.store.audit(task.id, "goal_planned", {
          objective: decision.goalPlan.objective,
          successCriteria: decision.goalPlan.successCriteria,
          assumptions: decision.goalPlan.assumptions,
          strategy: decision.goalPlan.strategy
        });
      }
      if (!decision.toolCall) {
        if (decision.done) task.status = "completed";
        await this.store.put(task);
        if (decision.done) this.authorizedTasks.delete(task.id);
        return this.speak(task, decision.done ? completionSpeech(decision.speech) : decision.speech);
      }
      const tool = this.tools.get(decision.toolCall.name);
      if (!tool) return this.finish(task, "failed", `The requested tool ${decision.toolCall.name} is not installed.`);
      task.title = (decision.goalPlan?.objective || `${tool.name.replaceAll("_", " ")}: ${Object.values(decision.toolCall.arguments)[0] ?? ""}`).slice(0, 100);
      task.tool = tool.name;
      task.input = decision.toolCall.arguments;
      this.store.audit(task.id, "tool_proposed", { name: tool.name, input: decision.toolCall.arguments, risk: tool.risk });
      if (this.policy.requiresConfirmation(tool.risk) && !this.authorizedTasks.has(task.id)) {
        this.pending.set(task.id, { ...decision.toolCall, step: 0, history: [], plan: decision.goalPlan, failureCount: 0, criterionProgress: [], createdAt: Date.now() });
        task.status = "awaiting_confirmation";
        await this.store.put(task);
        return this.speak(task, taskConfirmationPrompt(task, decision.goalPlan, tool.name, decision.toolCall.arguments));
      }
      await this.speak(task, decision.speech);
      return this.execute(task, tool.name, decision.toolCall.arguments, user, 0, [], decision.goalPlan, 0, []);
    } catch (error) {
      this.store.audit(task.id, "agent_failed", { message: (error as Error).message.slice(0, 500) });
      return this.finish(task, "failed", "I couldn't plan that. Please try again.");
    }
  }

  private async execute(
    task: TaskRecord,
    name: string,
    input: Record<string, unknown>,
    user?: UserProfile,
    step = 0,
    history: ExecutionRecord[] = [],
    plan?: GoalPlan,
    failureCount = 0,
    criterionProgress: CriterionProgress[] = []
  ): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) return this.finish(task, "failed", "Tool is unavailable.");
    const resourceKey = "local-mac-side-effects";
    const activeOwner = this.activeToolOwners.get(resourceKey);
    const needsControlLease = tool.risk !== "read" || activeOwner === task.id;
    if (needsControlLease && activeOwner && activeOwner !== task.id) {
      this.store.audit(task.id, "tool_busy", { name, activeTaskId: activeOwner, userId: user?.id ?? "legacy" });
      return this.finish(task, "failed", "Another task is currently controlling this Mac. Try again when it finishes.");
    }
    const acquiredLease = !activeOwner && tool.risk !== "read";
    if (acquiredLease) this.activeToolOwners.set(resourceKey, task.id);
    try {
      return await this.executeAction(task, name, input, user, step, history, plan, failureCount, criterionProgress);
    } finally {
      if (acquiredLease && this.activeToolOwners.get(resourceKey) === task.id) this.activeToolOwners.delete(resourceKey);
    }
  }

  private async executeAction(
    task: TaskRecord,
    name: string,
    input: Record<string, unknown>,
    user?: UserProfile,
    step = 0,
    history: ExecutionRecord[] = [],
    plan?: GoalPlan,
    failureCount = 0,
    criterionProgress: CriterionProgress[] = []
  ): Promise<string> {
    const tool = this.tools.get(name)!;
    task.status = "running";
    this.store.audit(task.id, "tool_started", { name, input });
    await this.store.put(task);
    let result: ToolResult;
    try { result = await tool.execute(input, {
      caller: task.caller, taskId: task.id, userId: user?.id ?? "legacy",
      workspaceRoot: user?.workspaceRoot ?? this.config.workspaceRoot, model: user?.model ?? this.config.openai.model,
      agentNumber: task.calledNumber || user?.phoneNumber,
      preferredEmail: user?.notifyTo?.includes("@") ? user.notifyTo : undefined
    }); }
    catch (error) { result = { ok: false, summary: (error as Error).message }; }
    const currentHistory: ExecutionRecord[] = [...history, {
      name, input, ok: result.ok, summary: result.summary,
      effects: effectsForToolResult(name, input, result), evidence: compactResultEvidence(result)
    }];
    const currentFailures = failureCount + (result.ok ? 0 : 1);
    task.result = result;
    task.status = "running";
    this.store.audit(task.id, "tool_finished", { name, ok: result.ok, summary: result.summary });
    // Keep the model selected for this task. A complex request remains on
    // Astra across every step; a Terra failure escalates once and stays there.
    const model = task.executionModel ?? user?.model ?? this.config.openai.model;
    const resultData = result.data as { usage?: { input_tokens?: number; output_tokens?: number }; usageModel?: string; terminalFailure?: boolean } | undefined;
    if (resultData?.usage) task.usage = addUsage(task.usage, {
      inputTokens: resultData.usage.input_tokens ?? 0,
      outputTokens: resultData.usage.output_tokens ?? 0
    }, resultData.usageModel ?? model);
    if (!result.ok && resultData?.terminalFailure) return this.finish(task, "failed", `I couldn't finish that. ${result.summary}`);
    if (result.ok && (resultData as { taskComplete?: boolean } | undefined)?.taskComplete && !plan) {
      task.status = "completed"; await this.store.put(task);
      this.authorizedTasks.delete(task.id);
      void this.notifier.send(task, user).catch((error) => { task.error = `Notification failed: ${(error as Error).message}`; void this.store.put(task); });
      return this.speak(task, completionSpeech(result.summary));
    }
    if (currentFailures >= MAX_FAILURES) {
      return this.finish(task, "failed", `I couldn't complete that after ${MAX_FAILURES} different attempts. ${result.summary}`);
    }
    const activePlan = plan ?? fallbackGoal(task);
    const originalRequest = originalTaskRequest(task);
    let currentCriterionProgress = mergeCriterionProgress(activePlan, criterionProgress);
    let context = plannerContext(activePlan, originalRequest, currentHistory, currentFailures, currentCriterionProgress);
    let plannerResult: ToolResult = {
      ...result,
      data: {
        result: result.data, executionLedger: currentHistory, goalPlan: activePlan,
        criterionProgress: currentCriterionProgress, remainingActions: context.remainingActions, failureCount: currentFailures
      }
    };
    let decision: AgentDecision;
    try {
      const planningModel = recoveryModel(model, this.config, currentFailures > 0);
      task.executionModel = planningModel;
      if (planningModel !== model) this.store.audit(task.id, "planner_escalated", { reason: "tool_failure", from: model, to: planningModel });
      decision = await this.brain.decide(task, "Evaluate every goal criterion from direct evidence. Choose one distinct next action only if required; otherwise report the outcome.", plannerResult, planningModel, context);
      task.usage = addUsage(task.usage, decision.usage, planningModel);
      currentCriterionProgress = mergeCriterionProgress(activePlan, currentCriterionProgress, decision.criterionProgress);
      context = plannerContext(activePlan, originalRequest, currentHistory, currentFailures, currentCriterionProgress);
      this.store.audit(task.id, "criteria_assessed", { progress: currentCriterionProgress });
    } catch (error) {
      this.store.audit(task.id, "replanning_failed", { message: (error as Error).message.slice(0, 500) });
      return this.finish(task, "failed", `I couldn't verify the complete task. ${result.summary}`);
    }
    let repeatReplans = 0;
    while (decision.toolCall) {
      const nextAction = { name: decision.toolCall.name, input: decision.toolCall.arguments };
      const repeated = currentHistory.find((action) => actionFingerprint(action) === actionFingerprint(nextAction));
      if (!repeated) break;
      if (repeatReplans >= MAX_REPEAT_REPLANS) {
        const verifiedComplete = completionAudit(originalRequest, activePlan, currentHistory, currentCriterionProgress).ok;
        const message = verifiedComplete
          ? (decision.speech || repeated.summary || "The requested outcome is complete.")
          : `I couldn't verify the requested outcome. ${repeated.summary}`;
        return this.finish(task, verifiedComplete ? "completed" : "failed", message);
      }
      repeatReplans += 1;
      this.store.audit(task.id, "duplicate_action_replanned", { name: nextAction.name, attempt: repeatReplans, priorOk: repeated.ok });
      plannerResult = {
        ok: false,
        summary: `That action already ${repeated.ok ? "succeeded" : "failed"} and will not be repeated. Choose a different recovery action or finish.`,
        data: {
          executionLedger: currentHistory, goalPlan: activePlan, criterionProgress: currentCriterionProgress,
          remainingActions: context.remainingActions, failureCount: currentFailures
        }
      };
      try {
        const planningModel = recoveryModel(model, this.config, true);
        task.executionModel = planningModel;
        if (planningModel !== model) this.store.audit(task.id, "planner_escalated", { reason: "duplicate_recovery", from: model, to: planningModel });
        decision = await this.brain.decide(task, "Do not repeat an action from the ledger. Select a distinct recovery only when needed, or finish with the verified outcome.", plannerResult, planningModel, context);
        task.usage = addUsage(task.usage, decision.usage, planningModel);
        currentCriterionProgress = mergeCriterionProgress(activePlan, currentCriterionProgress, decision.criterionProgress);
        context = plannerContext(activePlan, originalRequest, currentHistory, currentFailures, currentCriterionProgress);
        this.store.audit(task.id, "criteria_assessed", { progress: currentCriterionProgress });
      } catch (error) {
        this.store.audit(task.id, "replanning_failed", { message: (error as Error).message.slice(0, 500) });
        return this.finish(task, "failed", `I couldn't verify the complete task. ${result.summary}`);
      }
    }
    let completionReplans = 0;
    while (true) {
      const audit = completionAudit(originalRequest, activePlan, currentHistory, currentCriterionProgress);
      const repeated = decision.toolCall ? currentHistory.find((action) => actionFingerprint(action) === actionFingerprint({ name: decision.toolCall!.name, input: decision.toolCall!.arguments })) : undefined;
      if (decision.toolCall && !repeated) break;
      if (!decision.toolCall && audit.ok) break;
      if (!decision.toolCall && currentCriterionProgress.some((criterion) => criterion.status === "blocked")) {
        return this.finish(task, "failed", decision.speech || `I couldn't finish that. ${currentCriterionProgress.find((criterion) => criterion.status === "blocked")?.evidence ?? result.summary}`);
      }
      if (repeated && audit.ok) { decision = { ...decision, done: true, toolCall: undefined }; break; }
      if (completionReplans >= MAX_REPEAT_REPLANS) {
        const missing = audit.explanation.slice(0, 2).join("; ") || "the requested result has no direct completion evidence";
        return this.finish(task, "failed", `I couldn't verify the complete task: ${missing}.`);
      }
      completionReplans += 1;
      const reason = repeated
        ? `The proposed ${repeated.name} action already ${repeated.ok ? "succeeded" : "failed"} and cannot be repeated.`
        : `Completion was rejected because evidence is still missing for: ${audit.explanation.join("; ")}.`;
      this.store.audit(task.id, "completion_rejected", { attempt: completionReplans, missing: audit.missing, unmetCriteria: audit.unmetCriteria, repeated: repeated?.name });
      plannerResult = {
        ok: false,
        summary: `${reason} Choose one distinct action that produces the missing outcome, or report a genuine blocker.`,
        data: {
          executionLedger: currentHistory, goalPlan: activePlan, criterionProgress: currentCriterionProgress,
          engineAudit: audit, remainingActions: context.remainingActions, failureCount: currentFailures
        }
      };
      try {
        const planningModel = recoveryModel(model, this.config, true);
        task.executionModel = planningModel;
        if (planningModel !== model) this.store.audit(task.id, "planner_escalated", { reason: "completion_recovery", from: model, to: planningModel });
        decision = await this.brain.decide(task, "The task is not complete. Use the durable request and ledger to perform one distinct action that proves the missing outcome.", plannerResult, planningModel, context);
        task.usage = addUsage(task.usage, decision.usage, planningModel);
        currentCriterionProgress = mergeCriterionProgress(activePlan, currentCriterionProgress, decision.criterionProgress);
        context = plannerContext(activePlan, originalRequest, currentHistory, currentFailures, currentCriterionProgress);
        this.store.audit(task.id, "criteria_assessed", { progress: currentCriterionProgress });
      } catch (error) {
        this.store.audit(task.id, "replanning_failed", { message: (error as Error).message.slice(0, 500) });
        return this.finish(task, "failed", `I couldn't verify the complete task. ${result.summary}`);
      }
    }
    if (decision.toolCall && currentHistory.length < MAX_ACTIONS) {
      const nextTool = this.tools.get(decision.toolCall.name);
      if (!nextTool) return this.finish(task, "failed", `The requested tool ${decision.toolCall.name} is not installed.`);
      task.title = `${nextTool.name.replaceAll("_", " ")}: ${Object.values(decision.toolCall.arguments)[0] ?? ""}`.slice(0, 100);
      task.tool = nextTool.name; task.input = decision.toolCall.arguments;
      this.store.audit(task.id, "tool_proposed", { name: nextTool.name, input: decision.toolCall.arguments, risk: nextTool.risk, step: step + 1 });
      if (this.policy.requiresConfirmation(nextTool.risk) && !this.authorizedTasks.has(task.id)) {
        this.pending.set(task.id, {
          ...decision.toolCall, step: step + 1, history: currentHistory, plan: activePlan,
          failureCount: currentFailures, criterionProgress: currentCriterionProgress, createdAt: Date.now()
        });
        task.status = "awaiting_confirmation";
        await this.store.put(task);
        return this.speak(task, taskConfirmationPrompt(task, activePlan, nextTool.name, decision.toolCall.arguments));
      }
      await this.store.put(task);
      return this.execute(task, nextTool.name, decision.toolCall.arguments, user, step + 1, currentHistory, activePlan, currentFailures, currentCriterionProgress);
    }
    if (decision.toolCall && currentHistory.length >= MAX_ACTIONS) return this.finish(task, "failed", "I stopped at twelve actions to prevent a loop.");
    const finalAudit = completionAudit(originalRequest, activePlan, currentHistory, currentCriterionProgress);
    const goalComplete = finalAudit.ok && (currentCriterionProgress.length > 0 || result.ok);
    task.status = goalComplete ? "completed" : "failed";
    await this.store.put(task);
    this.authorizedTasks.delete(task.id);
    void this.notifier.send(task, user).catch((error) => { task.error = `Notification failed: ${(error as Error).message}`; void this.store.put(task); });
    const finalSpeech = goalComplete
      ? (decision.speech || result.summary)
      : /\b(couldn['’]?t|failed|unable|error|blocked|not)\b/i.test(decision.speech) ? decision.speech : `I couldn't finish that. ${finalAudit.explanation[0] ?? result.summary}`;
    return this.speak(task, goalComplete ? completionSpeech(finalSpeech) : finalSpeech);
  }

  private async finish(task: TaskRecord, status: TaskRecord["status"], speech: string) {
    this.pending.delete(task.id);
    this.authorizedTasks.delete(task.id);
    task.status = status;
    task.error = status === "failed" ? speech : undefined;
    await this.store.put(task);
    return this.speak(task, status === "completed" ? completionSpeech(speech) : speech);
  }

  private async speak(task: TaskRecord, speech: string) {
    const concise = conciseSpeech(speech);
    task.transcript.push({ at: new Date().toISOString(), speaker: "agent", text: concise, final: true });
    await this.store.put(task);
    return concise;
  }
}
