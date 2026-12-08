const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Hono } = require("hono");

test("thread history stops when the daemon repeats its cursor", async () => {
  const { installThreadRoutes } = await import("../bridge/native-host/thread-routes.mjs");
  const app = new Hono();
  let reads = 0;
  installThreadRoutes(app, {
    withDesktop: (c, run) => run(null)
      .then((value) => c.json(value))
      .catch((error) => c.json({ error: error.message }, 503)),
    detail: async () => {
      reads += 1;
      return { snapshotSequence: reads, historyCursor: "same", projection: { visibleTurnItems: [] } };
    },
  });
  const response = await app.request("/api/orchestration/threads/x/history?cursor=same&throughEntryId=missing");
  assert.equal(response.status, 200);
  assert.equal(reads, 1);
  assert.deepEqual(await response.json(), {
    items: [], snapshotSequence: 1, nextCursor: null, hasMoreHistory: false,
  });
});
