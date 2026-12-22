const assert = require("node:assert/strict");
const { test } = require("node:test");

async function fixture() {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const { workPage } = await import("../bridge/native-host/deferred-work.mjs");
  const thread = { id: "thread", cwd: "/test", createdAt: 1, updatedAt: 3 };
  const turn = {
    id: "run", startedAt: 1, completedAt: 3, status: "completed",
    items: [
      { id: "user", type: "userMessage", content: [{ type: "text", text: "question" }] },
      { id: "edit", type: "fileChange", changes: [{ path: "a", diff: "+patch" }] },
      { id: "think", type: "reasoning", summary: ["x".repeat(2000)] },
      ...Array.from({ length: 130 }, (_, i) => ({
        id: "cmd-" + i, type: "commandExecution", command: "echo " + "测".repeat(500),
        aggregatedOutput: "private output".repeat(500), exitCode: 0,
      })),
      { id: "tool", type: "mcpToolCall", tool: "lookup", arguments: { key: "q".repeat(4000) },
        result: { content: [{ type: "text", text: "tool result" }] } },
      { id: "reply", type: "agentMessage", text: "answer" },
    ],
  };
  const client = { call: async (method) => method === "thread/read" ? { thread } : { data: [turn], nextCursor: "older" } };
  const { detail } = createThreadViews({
    queue: { list: async () => [] }, defaultModel: async () => "model", isBridgeThread: () => false,
  });
  return {
    turn,
    read: (deferWork) => detail(client, thread.id, { bounded: true, deferMedia: true, deferWork }),
    page: (cursor, id) => workPage(detail, client, thread.id, cursor, id),
  };
}

test("bounded work preserves chat and pages omitted rows without touching full reads", async () => {
  const { read, page } = await fixture();
  const full = await read(false);
  const data = await read(true);
  assert.deepEqual(data.projection.messages, full.projection.messages);
  assert.equal(data.historyCursor, "older");
  assert.equal(data.latestLocalTurnOrdinal, full.latestLocalTurnOrdinal);
  assert.equal(data.projection.turnItems.length, 3);
  assert.ok(JSON.stringify(data).length < JSON.stringify(full).length / 20);
  assert.doesNotMatch(JSON.stringify(data), /private output|patch|tool result/);
  const anchor = data.projection.turnItems[1];
  assert.equal(anchor.outputOmitted, true);
  assert.equal(anchor.deferredWork.itemCount, 133);
  let cursor = anchor.deferredWork.cursor;
  const rows = [];
  do {
    const batch = await page(cursor, anchor.id);
    assert.ok(batch.items.length > 0 && batch.items.length <= 64);
    assert.ok(Buffer.byteLength(JSON.stringify(batch.items)) < 96 * 1024);
    assert.notEqual(batch.nextCursor, cursor);
    rows.push(...batch.items);
    cursor = batch.nextCursor;
  } while (cursor);
  assert.deepEqual(rows.map((row) => row.item.id), full.projection.turnItems.slice(1, -1).map((item) => item.id));
  assert.ok(rows.every((row) => row.item.outputOmitted && !row.item.deferredWork));
  assert.equal(full.projection.turnItems[1].diffStr, "+patch");
  assert.match(full.projection.turnItems[3].output, /private output/);
  assert.equal(full.projection.turnItems.at(-2).input.key.length, 4000);
});

test("work cursors reject changed groups and live rows stay individually accessible", async () => {
  const { read, page, turn } = await fixture();
  const anchor = (await read(true)).projection.turnItems[1];
  turn.items.splice(2, 1);
  await assert.rejects(page(anchor.deferredWork.cursor, anchor.id), /history changed/);
  turn.status = "inProgress";
  const live = await read(true);
  assert.equal(live.projection.turnItems.length, turn.items.length);
  assert.doesNotMatch(JSON.stringify(live), /private output|patch|tool result/);
});

test("work pages respect the UTF-8 byte budget before the row limit", async () => {
  const { read, page, turn } = await fixture();
  for (const item of turn.items) {
    if (item.type === "commandExecution") item.id += "测".repeat(600);
  }
  const anchor = (await read(true)).projection.turnItems[1];
  const batch = await page(anchor.deferredWork.cursor, anchor.id);
  assert.ok(batch.items.length > 0 && batch.items.length < 64);
  assert.ok(Buffer.byteLength(JSON.stringify(batch.items)) <= 96 * 1024);
  assert.ok(batch.nextCursor);
});

test("malformed work cursors return 400 without requesting desktop history", async () => {
  const { Hono } = require("hono");
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const { installThreadRoutes } = await import("../bridge/native-host/thread-routes.mjs");
  const app = new Hono();
  const { withDesktop } = createThreadViews({ openDesktop: () => ({ close() {} }) });
  let reads = 0;
  installThreadRoutes(app, {
    withDesktop,
    detail: () => { reads++; throw Error("Desktop unavailable"); },
  });
  const request = (encoded) => app.request(
    "/api/orchestration/threads/thread/history?" + new URLSearchParams({
      view: "work", cursor: "mlw1." + encoded, throughEntryId: "anchor",
    }),
  );
  for (const input of ["a", "{}", '[null,0,1,"invalid",0]']) {
    const response = await request(Buffer.from(input).toString("base64url"));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, "Invalid work cursor");
  }
  assert.equal(reads, 0);
  const valid = Buffer.from(JSON.stringify([null, 0, 1, "a".repeat(43), 0])).toString("base64url");
  assert.equal((await request(valid)).status, 503);
  assert.equal(reads, 1);
});
