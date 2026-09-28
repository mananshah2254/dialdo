export type Risk = "read" | "external" | "dangerous";
export type TaskStatus = "authenticating" | "listening" | "awaiting_confirmation" | "running" | "completed" | "failed" | "denied";

export interface ToolContext {
  caller: string;
  taskId: string;
  userId: string;
  workspaceRoot: string;
  model?: string;
  agentNumber?: string;
  preferredEmail?: string;
}

export interface UserProfile {
  id: string;
  name: string;
  phoneNumber?: string;
  workspaceRoot: string;
  allowedCallers: string[];
  pinHash: string;
  notifyChannel: "email" | "sms" | "none";
  notifyTo?: string;
  model: string;
  enabled: boolean;
  createdAt: string;
  provisioningRequestId?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  risk: Risk;
  inputSchema: Record<string, unknown>;
  execute(input: Record<string, unknown>, context: ToolContext): Promise<ToolResult>;
}

export interface ToolResult {
  ok: boolean;
  summary: string;
  data?: unknown;
}

export interface TranscriptLine {
  at: string;
  speaker: "caller" | "agent" | "system";
  text: string;
  final: boolean;
}

export interface TaskRecord {
  id: string;
  callSid: string;
  caller: string;
  createdAt: string;
  updatedAt: string;
  status: TaskStatus;
  title: string;
  transcript: TranscriptLine[];
  tool?: string;
  input?: Record<string, unknown>;
  result?: ToolResult;
  error?: string;
  authenticated?: boolean;
  authAttempts?: number;
  userId?: string;
  calledNumber?: string;
  /** Model that owns the current task. Persisted so confirmation/resume and
   * recovery never silently downgrade a complex task to the user default. */
  executionModel?: string;
  usage?: { inputTokens: number; outputTokens: number; estimatedUsd: number };
}

export interface GoalPlan {
  objective: string;
  successCriteria: string[];
  assumptions: string[];
  strategy?: string[];
}

export type CriterionStatus = "met" | "unmet" | "blocked";

export interface CriterionProgress {
  criterion: string;
  status: CriterionStatus;
  evidence: string;
}

export interface ExecutionRecord {
  name: string;
  input: Record<string, unknown>;
  ok: boolean;
  summary: string;
  effects?: string[];
  evidence?: Record<string, unknown>;
}

export interface PlannerContext {
  goal: GoalPlan;
  originalRequest: string;
  requiredOutcomes: string[];
  executionLedger: ExecutionRecord[];
  remainingActions: number;
  failureCount: number;
  criterionProgress?: CriterionProgress[];
}

export interface AgentDecision {
  speech: string;
  done: boolean;
  toolCall?: { name: string; arguments: Record<string, unknown> };
  goalPlan?: GoalPlan;
  criterionProgress?: CriterionProgress[];
  usage?: { inputTokens: number; outputTokens: number };
}
