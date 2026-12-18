import { describe, expect, it } from "vite-plus/test";
import { shouldQueueAntigravityFollowUp } from "./followUpBehavior";

describe("Antigravity follow-ups", () => {
  const idle = {
    environmentId: "mobilecodex-local",
    threadId: "antigravity:session",
    active: false,
    hasBacklog: false,
    answeringRequest: false,
  };

  it("sends the first prompt normally and queues behind running or waiting prompts", () => {
    expect(shouldQueueAntigravityFollowUp(idle)).toBe(false);
    expect(shouldQueueAntigravityFollowUp({ ...idle, active: true })).toBe(true);
    expect(shouldQueueAntigravityFollowUp({ ...idle, hasBacklog: true })).toBe(true);
  });

  it("does not redirect approvals, other engines or unrelated environments", () => {
    const busy = { ...idle, active: true, hasBacklog: true };
    expect(shouldQueueAntigravityFollowUp({ ...busy, answeringRequest: true })).toBe(false);
    expect(shouldQueueAntigravityFollowUp({ ...busy, threadId: "codex" })).toBe(false);
    expect(shouldQueueAntigravityFollowUp({ ...busy, environmentId: "other" })).toBe(false);
  });
});
