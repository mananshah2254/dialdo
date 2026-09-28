export const USER_MODELS = ["gpt-5.6-terra", "gpt-5.6-luna"] as const;
export type UserModel = typeof USER_MODELS[number];

export const DEFAULT_USER_MODEL: UserModel = "gpt-5.6-terra";
// Terra handles routine requests cheaply. Astra owns complex computer-use
// tasks and recovery so it can keep the entire plan in context.
export const COMPUTER_MODEL = "gpt-6-astra" as const;
export const RECOVERY_MODEL = "gpt-6-astra" as const;

export function isUserModel(value: string): value is UserModel {
  return (USER_MODELS as readonly string[]).includes(value);
}

export type ReasoningPhase = "plan" | "advance" | "recovery" | "visual" | "verify";

export function reasoningEffort(model: string, phase: ReasoningPhase): "none" | "low" | "medium" | undefined {
  if (model === "gpt-6-astra") {
    // Astra requires at least low reasoning; verify can still be low because
    // the model does not support a no-reasoning mode.
    return phase === "recovery" ? "medium" : "low";
  }
  if (model === "gpt-5.6-terra" || model === "gpt-5.6-sol") {
    if (phase === "recovery") return "medium";
    if (phase === "verify") return "none";
    return "low";
  }
  if (model === "gpt-5.6-luna") return phase === "recovery" ? "low" : "none";
  if (model === "gpt-5.4-mini") return phase === "verify" ? "none" : "low";
  if (model === "gpt-5.4-nano") return "none";
  return undefined;
}

export function reasoningRequest(model: string, phase: ReasoningPhase) {
  const effort = reasoningEffort(model, phase);
  return effort ? { reasoning: { effort } } : {};
}
