const assert = require("node:assert/strict");
const { mkdir, mkdtemp, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { join } = require("node:path");
const { test } = require("node:test");
const { tmpdir } = require("node:os");
const { WebSocketServer } = require("ws");

test("a failed desktop initialize is torn down so the pool reconnects", { timeout: 10_000 }, async (t) => {
  const home = await mkdtemp(join(tmpdir(), "mc-desktop-"));
  const controlDir = join(home, "app-server-control");
  await mkdir(controlDir, { recursive: true });
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  let connections = 0;
  let rejectInitialize = true;
  const closed = [];
  wss.on("connection", (ws) => {
    connections += 1;
    const index = connections;
    ws.on("close", () => closed[index]?.());
    ws.on("message", (raw) => {
      const message = JSON.parse(raw);
      if (message.method === "initialize") {
        ws.send(JSON.stringify(rejectInitialize
          ? { id: message.id, error: { message: "unsupported protocol" } }
          : { id: message.id, result: {} }));
      } else if (message.method === "initialized") {
        return;
      } else {
        ws.send(JSON.stringify({ id: message.id, result: { ok: true } }));
      }
    });
  });
  const firstClosed = new Promise((resolve) => { closed[1] = resolve; });
  await new Promise((resolve) => server.listen(join(controlDir, "app-server-control.sock"), resolve));
  t.after(async () => {
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(home, { recursive: true, force: true });
  });
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  });

  const { desktopClient } = await import("../bridge/t3-desktop.mjs");
  const first = desktopClient();
  await assert.rejects(() => first.call("thread/list", {}), /unsupported protocol/);
  first.close();
  await firstClosed;
  // Let the client observe the close before acquiring the pooled connection again.
  await new Promise((resolve) => setTimeout(resolve, 100));

  rejectInitialize = false;
  const second = desktopClient();
  assert.deepEqual(await second.call("probe", {}), { ok: true });

  // A socket that dies after initialize fails the next call immediately instead of
  // waiting out the request timeout.
  for (const websocket of wss.clients) websocket.terminate();
  await new Promise((resolve) => setTimeout(resolve, 100));
  const startedCall = Date.now();
  await assert.rejects(() => second.call("probe-again", {}), (error) => {
    assert.match(error.message, /Mac disconnected/);
    assert.equal(error.deliveryUnsent, true);
    return true;
  });
  assert.ok(Date.now() - startedCall < 1000);
  second.close();
  assert.equal(connections, 2);
});
