import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

export type FollowUpBehavior = Extract<ActiveTurnComposerAction, "queue" | "steer">;

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

// Antigravity serializes prompts and rejects steering. Its detail snapshot can
// lag the shell or the previous phone send, and a held queue has no active run.
export function shouldQueueAntigravityFollowUp(input: {
  readonly environmentId: string;
  readonly threadId: string;
  readonly active: boolean;
  readonly hasBacklog: boolean;
  readonly answeringRequest: boolean;
}): boolean {
  return (
    input.environmentId.startsWith("mobilecodex-") &&
    input.threadId.startsWith("antigravity:") &&
    !input.answeringRequest &&
    (input.active || input.hasBacklog)
  );
}
