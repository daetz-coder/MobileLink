const assert = require("node:assert/strict");
const { test } = require("node:test");

test("searches older visible messages across projects and navigates hits within one chat", async () => {
  const { threadSearchReader } = await import("../bridge/thread-search.mjs");
  const records = [
    { type: "user_message", messageId: "early", runId: "run-1", text: "旧日志：Boot failure", createdAt: "2026-12-01T09:00:00Z" },
    { type: "execution", messageId: "ignored", text: "Boot failure" },
    { type: "assistant_message", messageId: "last", runId: "run-2", text: "Boot failure, then BOOT FAILURE" },
  ];
  const calls = [];
  const reader = threadSearchReader(async (id) => {
    calls.push(id);
    return { projection: { visibleTurnItems: records.map(item => ({ item })) } };
  });
  const rows = [
    { id: "chat", status: "idle", updatedAt: "v1", projectId: "project-a" },
    { id: "other", status: "idle", updatedAt: "v1", projectId: "project-b" },
  ];
  const signal = new AbortController().signal;
  const { matches } = await reader.search(rows, { query: "boot failure", projectIds: ["project-a"] }, signal);
  assert.deepEqual(calls, ["chat"]);
  assert.equal(matches.length, 1);
  assert.deepEqual(matches[0], {
    threadId: "chat", projectId: "project-a", source: "assistant",
    snippet: records[2].text, messageId: "last", messageCreatedAt: null, hits: 2,
  });
  const found = await reader.find(rows[0], { query: "BOOT FAILURE", offset: -1 }, 8);
  assert.equal(found.totalMatches, 3);
  assert.equal(found.activeIndex, 2);
  assert.deepEqual(found.match, { entryId: "last", runId: "run-2", occurrence: 1 });
  assert.deepEqual(calls, ["chat"]);
  await reader.find({ ...rows[0], updatedAt: "v2" }, { query: "旧日志" }, 9);
  assert.deepEqual(calls, ["chat", "chat"]);
});

test("search includes paginated provider history and counts repeated boundary rows once", async () => {
  const { threadSearchReader } = await import("../bridge/thread-search.mjs");
  const cursors = [];
  const message = (messageId, text) => ({ item: { type: "user_message", messageId, text } });
  const rows = [
    { visibleTurnItems: [message("boundary", "Needle at page edge"), message("recent", "Most recent note")] },
    { visibleTurnItems: [message("earliest", "Needle in older Claude history"), message("boundary", "Needle at page edge")] },
  ];
  const reader = threadSearchReader(async (_id, _client, cursor = null) => {
    cursors.push(cursor);
    return cursor === null
      ? { historyCursor: "older", projection: rows[0] }
      : { historyCursor: "older", projection: rows[1] }; // Stop on a repeated cursor.
  });
  const thread = { id: "claude:chat", status: "idle", updatedAt: "v1", projectId: "project" };
  const { matches } = await reader.search([thread], { query: "needle" }, new AbortController().signal);
  assert.equal(matches[0].hits, 2);
  const found = await reader.find(thread, { query: "needle" }, 10);
  assert.equal(found.totalMatches, 2);
  assert.equal(found.match.entryId, "earliest");
  assert.deepEqual(cursors, [null, "older"]);
});
