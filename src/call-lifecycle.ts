import type { TaskRecord, TaskStatus } from "./types.js";

const TERMINAL_STATUSES = new Set<TaskStatus>(["completed", "failed", "denied"]);

export function shouldEndCall(task: Pick<TaskRecord, "status">) {
  return TERMINAL_STATUSES.has(task.status);
}

export function conversationRelayResponse(task: Pick<TaskRecord, "status">, speech: string) {
  if (shouldEndCall(task)) {
    return { type: "end", handoffData: JSON.stringify({ reasonCode: `task-${task.status}`, speech }) };
  }
  return { type: "text", token: speech, last: true, interruptible: true, preemptible: true };
}
