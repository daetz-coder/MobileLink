const assert = require("node:assert/strict");
const { test } = require("node:test");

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
