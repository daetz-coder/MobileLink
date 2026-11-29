const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { mkdir, mkdtemp, rm } = require("node:fs/promises");
const { createServer } = require("node:http");
const { join } = require("node:path");
const { createInterface } = require("node:readline");
const test = require("node:test");
const { WebSocketServer } = require("ws");

test("forwards requests, streamed output and EOF on the private socket", { timeout: 6000 }, async t => {
  const root = await mkdtemp("/tmp/mobilecodex-stdio-");
  const directory = join(root, "app-server-control");
  await mkdir(directory);
  const http = createServer();
  const server = new WebSocketServer({ server: http, path: "/rpc" });
  http.listen(join(directory, "app-server-control.sock"));
  await once(http, "listening");
  const client = spawn(process.execPath, [join(__dirname, "shared-codex-stdio.cjs"), "false"], {
    env: { ...process.env, CODEX_HOME: root, BASH_ENV: join(root, "session.sh") },
  });
  t.after(async () => {
    client.kill();
    for (const socket of server.clients) socket.terminate();
    server.close();
    await new Promise(resolve => http.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const ended = once(client, "exit");
  const input = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
  const [socket] = await once(server, "connection");
  const received = once(socket, "message");
  client.stdin.write(JSON.stringify({ id: 7, method: "thread/resume", params: { threadId: "sample", config: { model: "original" } } }) + "\n");
  const request = JSON.parse((await received)[0]);
  assert.deepEqual(request.params.config, {
    model: "original",
    "shell_environment_policy.set.BASH_ENV": join(root, "session.sh"),
    "features.instant_interrupt": false,
  });
  socket.send(JSON.stringify({ id: 7, result: { thread: { id: "sample" } } }));
  socket.send(JSON.stringify({ method: "item/agentMessage/delta", params: { delta: "羊\n群" } }));
  assert.equal(JSON.parse((await input.next()).value).result.thread.id, "sample");
  assert.equal(JSON.parse((await input.next()).value).params.delta, "羊\n群");
  client.stdin.end();
  assert.equal((await ended)[0], 0);
});
