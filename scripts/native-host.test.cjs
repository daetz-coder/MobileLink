const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { WebSocket } = require("ws");

async function waitFor(check, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw Error("Timed out waiting for the RPC stream");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("malformed WebSocket upgrade targets are rejected without throwing", async () => {
  const { createRpcSocket } = await import("./native-host/rpc.mjs");
  const rpc = createRpcSocket({
    takeTicket: () => false,
    catalogWatchers: new Set(),
    detailWatchers: new Map(),
  });
  try {
    const ended = [];
    const socket = { end: (value) => ended.push(value) };
    assert.equal(rpc.upgrade({ url: "//", headers: {} }, socket, Buffer.alloc(0)), true);
    assert.match(ended[0], /400 Bad Request/);
    assert.equal(rpc.upgrade({ url: "/rpc", headers: {} }, socket, Buffer.alloc(0)), false);
  } finally {
    rpc.close();
  }
});

test("subscribeThread streams a snapshot and releases its detail watcher", async () => {
  const { createRpcSocket } = await import("./native-host/rpc.mjs");
  const threadId = "11111111-1111-4111-8111-111111111111";
  const detailWatchers = new Map();
  const rpc = createRpcSocket({
    takeTicket: () => true,
    detailWatchers,
    catalogWatchers: new Set(),
    requestSources: new Map(),
    refreshRequestWatchers: () => {},
    bridgeFor: () => null,
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    detailVersions: new Map(),
    detailHash: () => "test-hash",
    rememberDetail: () => {},
    compactSnapshot: (value) => value,
    catalog: { since: () => null },
    detail: async () => ({
      snapshotSequence: 1,
      projection: { thread: { id: threadId }, turnItems: [] },
    }),
  });
  const server = createServer();
  server.on("upgrade", rpc.upgrade);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?wsTicket=ticket`);
  const messages = [];
  ws.on("message", (raw) => messages.push(JSON.parse(raw)));
  try {
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.send(JSON.stringify({
      _tag: "Request",
      id: "sub",
      tag: "orchestration.subscribeThread",
      payload: { threadId, requestCompletionMarker: true },
    }));
    await waitFor(() => messages.some((message) =>
      message._tag === "Chunk" && message.values?.[0]?.kind === "synchronized"));
    assert.equal(messages.some((message) =>
      message._tag === "Exit" && message.exit?._tag === "Failure"), false);
    assert.equal(detailWatchers.get(threadId)?.size, 1);
    ws.send(JSON.stringify({ _tag: "Interrupt", requestId: "sub" }));
    await waitFor(() => !detailWatchers.has(threadId));
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
    rpc.close();
  }
});

test("the public token endpoint rejects oversized bodies before reading them", async () => {
  const { Hono } = require("hono");
  const { installAuthRoutes } = await import("./native-host/auth.mjs");
  const app = new Hono();
  installAuthRoutes(app, {
    key: "k".repeat(40),
    matches: () => false,
    nativeToken: "native-token",
    environment: { environmentId: "test-environment" },
  });
  const oversized = await app.request("/oauth/token", {
    method: "POST",
    body: "x".repeat(9000),
  });
  assert.equal(oversized.status, 413);
  const invalid = await app.request("/oauth/token", {
    method: "POST",
    body: "grant_type=nope",
  });
  assert.equal(invalid.status, 403);
});
