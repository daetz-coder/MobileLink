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

test("gemini-sync invalidates catalog cache before refreshing catalog watchers", async () => {
  const { installThreadRoutes } = await import("../bridge/native-host/thread-routes.mjs");
  const app = new Hono();
  const order = [];
  installThreadRoutes(app, {
    gemini: {
      desktopInfo: async () => ({ chats: [] }),
      syncHistory: async (threadId) => {
        order.push("sync:" + threadId);
        return { synced: 1, total: 1, partial: false };
      },
    },
    catalog: {
      invalidate: () => order.push("invalidate"),
      since: () => null,
    },
    refreshCatalogWatchers: () => order.push("refresh"),
  });
  const response = await app.request("/api/mobilecodex/threads/gemini:test/gemini-sync", { method: "POST" });
  assert.equal(response.status, 200);
  assert.deepEqual(order, ["sync:gemini:test", "invalidate", "refresh"]);
});
