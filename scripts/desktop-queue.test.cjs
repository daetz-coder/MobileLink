// Offline integration test. Every Codex process uses a temporary home and a loopback model server.
const { mkdtemp, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createServer } = require("node:http");
const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const {
  createQueueClient,
  createDesktopQueue,
  installDesktopQueueRoutes,
} = require("./desktop-queue.cjs");
const { Hono } = require("hono");
const binary =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Condition did not settle");
}
(async () => {
  const root = await mkdtemp(join(tmpdir(), "mobilecodex-queue-fill-native-"));
  const modelRequests = [];
  const held = [];
  const model = createServer(async (req, res) => {
    if (req.url !== "/v1/responses") {
      res.writeHead(404).end();
      return;
    }
    for await (const chunk of req) {
    }
    modelRequests.push(req.url);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const id = "resp_" + randomUUID();
    res.write(
      "event: response.created\ndata: " +
        JSON.stringify({
          type: "response.created",
          response: { id, status: "in_progress", output: [] },
        }) +
        "\n\n",
    );
    const finish = () => {
      const item = {
        id: "msg_" + randomUUID(),
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          { type: "output_text", text: "Fixture complete.", annotations: [] },
        ],
      };
      res.write(
        "event: response.output_item.done\ndata: " +
          JSON.stringify({
            type: "response.output_item.done",
            output_index: 0,
            item,
          }) +
          "\n\n",
      );
      res.end(
        "event: response.completed\ndata: " +
          JSON.stringify({
            type: "response.completed",
            response: {
              id,
              status: "completed",
              output: [item],
              usage: { input_tokens: 10, output_tokens: 3, total_tokens: 13 },
            },
          }) +
          "\n\n",
      );
    };
    if (modelRequests.length <= 2) held.push({ res, finish });
    else finish();
  });
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  const port = model.address().port;
  await writeFile(
    join(root, "config.toml"),
    `model="queue-fixture"\nmodel_provider="queue_fixture"\n[model_providers.queue_fixture]\nname="queue_fixture"\nbase_url="http://127.0.0.1:${port}/v1"\nwire_api="responses"\nrequires_openai_auth=false\nsupports_websockets=false\n`,
  );
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    CODEX_HOME: root,
    LANG: "en_US.UTF-8",
  };
  const child = spawn(binary, ["app-server", "--listen", "stdio://"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const pending = new Map();
  const events = [];
  let next = 0;
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d.toString()));
  createInterface({ input: child.stdout }).on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
    } else events.push(m);
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++next;
      pending.set(id, { resolve, reject });
      child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  const client = createQueueClient({ env });
  try {
    await request("initialize", {
      clientInfo: { name: "queue_isolated_fixture", version: "1" },
      capabilities: { experimentalApi: true },
    });
    child.stdin.write('{"method":"initialized"}\n');
    const a = (await request("thread/start", { cwd: root })).thread.id;
    const sibling = (await request("thread/start", { cwd: root })).thread.id;
    const first = (
      await request("turn/start", {
        threadId: a,
        input: [{ type: "text", text: "First fixture task" }],
      })
    ).turn.id;
    const other = (
      await request("turn/start", {
        threadId: sibling,
        input: [{ type: "text", text: "Separate fixture session" }],
      })
    ).turn.id;
    await waitFor(() => held.length === 2);
    const queue = createDesktopQueue({
      client,
      statePath: join(root, "missing-legacy.json"),
      submissionsPath: join(root, "receipts"),
    });
    const app = new Hono();
    let principal = "superuser";
    app.use("*", async (c, next) => {
      c.set("yaPrincipal", { kind: principal });
      await next();
    });
    installDesktopQueueRoutes(app, { queue });
    const url = "/api/mobilecodex/desktop-queue/" + a;
    const post = (body) =>
      app.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    principal = "limited";
    assert.equal(
      (await post({ text: "refused", clientUserMessageId: randomUUID() }))
        .status,
      403,
    );
    principal = "superuser";
    assert.equal(
      (await post({ text: "", clientUserMessageId: randomUUID() })).status,
      400,
    );
    assert.equal(
      (await post({ text: "invalid id", clientUserMessageId: "../../bad" }))
        .status,
      400,
    );
    assert.equal((await (await app.request(url)).json()).canAdd, true);
    const id = randomUUID();
    const body = { text: "B after original", clientUserMessageId: id };
    const [one, two] = await Promise.all([post(body), post(body)]);
    assert.equal(one.status, 200);
    assert.equal(two.status, 200);
    const receipt = await one.json();
    assert.deepEqual(await two.json(), receipt);
    const c = await post({
      text: "C after B",
      clientUserMessageId: randomUUID(),
    });
    assert.equal(c.status, 200);
    const listed = await queue.list(a);
    assert.equal((await queue.counts([a, sibling])).get(a), 2);
    assert.deepEqual(
      listed.map((x) => x.text),
      ["B after original", "C after B"],
    );
    assert.equal(modelRequests.length, 2);
    assert(!held.some((x) => x.res.destroyed));
    for (const [threadId, turnId] of [
      [a, first],
      [sibling, other],
    ]) {
      const thread = (
        await request("thread/read", { threadId, includeTurns: true })
      ).thread;
      assert.equal(thread.turns.at(-1).id, turnId);
      assert.equal(thread.turns.at(-1).status, "inProgress");
    }
    assert.equal(
      (await post({ ...body, text: "different payload" })).status,
      409,
    );
    const updated = createDesktopQueue({
      client,
      statePath: join(root, "missing-legacy.json"),
      submissionsPath: join(root, "receipts"),
    });
    await client.request("thread/queue/delete", {
      threadId: a,
      queuedSubmissionId: receipt.queuedSubmissionId,
    });
    assert.deepEqual(
      await updated.add(a, id, [{ type: "text", text: body.text }]),
      receipt,
    );
    assert.equal((await queue.list(a)).length, 1);
    const last = (await queue.list(a))[0];
    await client.request("thread/queue/delete", {
      threadId: a,
      queuedSubmissionId: last.id,
    });
    const ambiguousId = randomUUID();
    let ambiguousAdds = 0;
    const ambiguousClient = {
      async request(method, params) {
        const result = await client.request(method, params);
        if (method === "thread/queue/add") {
          ambiguousAdds++;
          throw new Error("Lost response after commit");
        }
        return result;
      },
    };
    const ambiguous = createDesktopQueue({
      client: ambiguousClient,
      statePath: join(root, "missing.json"),
      submissionsPath: join(root, "ambiguous-receipts"),
    });
    const ambiguousInput = [
      { type: "text", text: "Already accepted before disconnect" },
    ];
    await assert.rejects(
      ambiguous.add(a, ambiguousId, ambiguousInput),
      /Lost response/,
    );
    const ambiguousItem = (
      await client.request("thread/queue/list", { threadId: a })
    ).data.find((x) => x.clientUserMessageId === ambiguousId);
    await client.request("thread/queue/delete", {
      threadId: a,
      queuedSubmissionId: ambiguousItem.id,
    });
    await assert.rejects(
      ambiguous.add(a, ambiguousId, ambiguousInput),
      /Delivery could not be confirmed/,
    );
    assert.equal(ambiguousAdds, 1);
    assert.equal((await queue.list(a)).length, 0);
    assert(!events.some((e) => e.method === "turn/completed"));
    await queue.add(a, randomUUID(), [
      { type: "text", text: "Queued third turn" },
    ]);
    await queue.add(a, randomUUID(), [
      { type: "text", text: "Queued fourth turn" },
    ]);
    held.forEach((x) => x.finish());
    await waitFor(
      () => events.filter((e) => e.method === "turn/completed").length === 4,
    );
    assert(
      events
        .filter((e) => e.method === "turn/completed")
        .every((e) => e.params.turn.status === "completed"),
    );
    const finishedThread = (
      await request("thread/read", { threadId: a, includeTurns: true })
    ).thread;
    const siblingThread = (
      await request("thread/read", { threadId: sibling, includeTurns: true })
    ).thread;
    assert.equal(finishedThread.turns.length, 3);
    assert(
      JSON.stringify(finishedThread.turns[1]).includes("Queued third turn"),
    );
    assert(
      JSON.stringify(finishedThread.turns[2]).includes("Queued fourth turn"),
    );
    assert.equal(siblingThread.turns.length, 1);
    assert.equal((await queue.list(a)).length, 0);
    assert.equal(modelRequests.length, 4);
    console.log(
      "PASS — real Codex: two active isolated turns survive queue submissions, order is preserved, parallel retries and restart retries are deduplicated, other session unaffected, HTTP authorization and validation enforced.",
    );
  } catch (error) {
    console.error(stderr.slice(-2000));
    throw error;
  } finally {
    client.close();
    child.stdin.end();
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      delay(1500),
    ]);
    if (child.exitCode === null) child.kill();
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
