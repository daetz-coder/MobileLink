const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

test("threadVisits persists mobile visits and advances read state on desktop continuation across all 3 engines", async (t) => {
  const { threadVisits } = await import("../bridge/thread-visits.mjs");
  const state = mkdtempSync(join(tmpdir(), "mobilelink-visits-"));
  t.after(() => rmSync(state, { recursive: true, force: true }));

  const now = Date.now();
  const iso = (offsetMs) => new Date(now + offsetMs).toISOString();

  const tracker = threadVisits(state);

  // Old completed thread before baseline does not flood unread.
  const legacy = tracker.apply({
    id: "codex-old",
    latestRunStartedAt: iso(-120_000),
    latestRunCompletedAt: iso(-60_000),
  });
  assert.ok(legacy.lastVisitedAt);
  assert.ok(Date.parse(legacy.lastVisitedAt) >= Date.parse(legacy.latestRunCompletedAt));

  // New run after baseline is unread until visited or continued.
  const claudeUnread = tracker.apply({
    id: "claude:1",
    latestUserMessageAt: iso(1_000),
    latestRunCompletedAt: iso(10_000),
  });
  assert.equal(claudeUnread.lastVisitedAt, iso(1_000));

  // User reads on Mac and sends a follow-up in Claude CLI -> previous run becomes read.
  const claudeContinued = tracker.apply({
    id: "claude:1",
    latestUserMessageAt: iso(20_000),
    latestRunCompletedAt: iso(10_000),
  });
  assert.equal(claudeContinued.lastVisitedAt, iso(20_000));

  // Next Claude reply completes after the follow-up -> unread again.
  const claudeNextReply = tracker.apply({
    id: "claude:1",
    latestUserMessageAt: iso(20_000),
    latestRunCompletedAt: iso(30_000),
  });
  assert.equal(claudeNextReply.lastVisitedAt, iso(20_000));

  // Same for Antigravity IDE.
  const agyContinued = tracker.apply({
    id: "antigravity:1",
    latestUserMessageAt: iso(25_000),
    latestRunCompletedAt: iso(15_000),
  });
  assert.equal(agyContinued.lastVisitedAt, iso(25_000));

  // For Codex, latestUserMessageAt equals updatedAt, so latestRunStartedAt is used instead.
  const codexUnread = tracker.apply({
    id: "codex-1",
    latestUserMessageAt: iso(12_000),
    latestRunStartedAt: iso(5_000),
    latestRunCompletedAt: iso(12_000),
  });
  assert.equal(codexUnread.lastVisitedAt, iso(5_000));

  const codexContinued = tracker.apply({
    id: "codex-1",
    latestUserMessageAt: iso(18_000),
    latestRunStartedAt: iso(18_000),
    latestRunCompletedAt: iso(12_000),
  });
  assert.equal(codexContinued.lastVisitedAt, iso(18_000));

  // Mobile visit is persisted across restarts and never regresses.
  assert.equal(tracker.record("codex-1", iso(40_000)), true);
  assert.equal(tracker.record("codex-1", iso(30_000)), false);

  const reloaded = threadVisits(state);
  const codexReloaded = reloaded.apply({
    id: "codex-1",
    latestRunStartedAt: iso(18_000),
    latestRunCompletedAt: iso(35_000),
  });
  assert.equal(codexReloaded.lastVisitedAt, iso(40_000));

  reloaded.clear("codex-1");
  const cleared = reloaded.apply({
    id: "codex-1",
    latestRunStartedAt: iso(18_000),
    latestRunCompletedAt: iso(50_000),
  });
  assert.equal(cleared.lastVisitedAt, iso(18_000));
});
