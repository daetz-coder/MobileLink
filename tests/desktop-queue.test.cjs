// Offline integration test. Every Codex process uses a temporary home and a loopback model server.
const { accessSync, constants } = require("node:fs");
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
  resolveCodexBinary,
} = require("../bridge/desktop-queue.cjs");
const { Hono } = require("hono");
const { test } = require("node:test");

test("remove before steering, retain a stale item, and restore it after a rejected steer", async (t) => {
  const calls = [];
  let fault;
  const item = {
    id: randomUUID(), clientUserMessageId: randomUUID(),
    input: [{ type: "text", text: "A queued message" }],
  };
  const root = await mkdtemp(join(tmpdir(), "mobilecodex-promote-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = createDesktopQueue({
    statePath: join(root, "legacy.json"),
    submissionsPath: join(root, "receipts"),
    client: {
      async request(method, params) {
        if (method === "thread/queue/list") return { data: [item], nextCursor: null };
        calls.push([method, params]);
        if (method === "thread/turns/list") return { data: [{ id: "active-turn", status: "inProgress" }] };
        if (method === "thread/queue/delete" && fault === "delete") throw Error("Connection lost");
        if (method === "turn/steer" && fault === "reject") throw Object.assign(Error("Turn changed"), { rpcError: true });
        if (method === "turn/steer" && fault === "reply") throw Error("Response lost");
        return { deleted: true };
      },
    },
  });
  const threadId = randomUUID();
  const [message] = await queue.list(threadId);
  const { dispatch, queueRunId } = await import("../bridge/t3-desktop.mjs");
  const queuedRunId = queueRunId(message);
  const send = (targetRunId) => dispatch(null, queue, {
    type: "queued-message.promote-to-steer", threadId, queuedRunId, targetRunId,
  });
  await assert.rejects(send("stale-turn"), /running turn has changed/);
  assert.deepEqual(calls.splice(0).map(([method]) => method), ["thread/turns/list"]);
  fault = "reject";
  await assert.rejects(send("active-turn"), /Turn changed/);
  assert.deepEqual(calls.splice(0).slice(1), [
    ["thread/queue/delete", { threadId, queuedSubmissionId: item.id }],
    ["turn/steer", { threadId, expectedTurnId: "active-turn", clientUserMessageId: item.clientUserMessageId, input: item.input }],
    ["thread/queue/add", { threadId, clientUserMessageId: item.clientUserMessageId, input: item.input }],
  ]);
  fault = undefined;
  await send("active-turn");
  assert.deepEqual(calls.splice(0).slice(1), [
    ["thread/queue/delete", { threadId, queuedSubmissionId: item.id }],
    ["turn/steer", { threadId, expectedTurnId: "active-turn", clientUserMessageId: item.clientUserMessageId, input: item.input }],
  ]);
  await dispatch(null, queue, { type: "queued-run.start", threadId, runId: queuedRunId });
  assert.deepEqual(calls.splice(0), [["thread/queue/start", { threadId, queuedSubmissionId: item.id }]]);

  fault = "reply";
  await assert.rejects(send("active-turn"), /Delivery could not be confirmed/);
  assert.deepEqual(calls.splice(0).map(([method]) => method), ["thread/turns/list", "thread/queue/delete", "turn/steer"]);
  await assert.rejects(send("active-turn"), /Delivery could not be confirmed/);
  assert.deepEqual(calls.splice(0).map(([method]) => method), ["thread/turns/list"]);

  fault = "delete";
  const newThread = randomUUID();
  await assert.rejects(queue.change(newThread, item.id, message.revision, undefined, { kind: "steer", targetRunId: "active-turn" }), /Delivery could not be confirmed/);
  assert.deepEqual(calls.map(([method]) => method), ["thread/turns/list", "thread/queue/delete"]);
});

test("a retry after a lost promotion points at the saved copy", async (t) => {
  const item = { id: randomUUID(), clientUserMessageId: randomUUID(), input: [{ type: "text", text: "Queued" }] };
  let queued = [item];
  const root = await mkdtemp(join(tmpdir(), "mobilecodex-promote-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const queue = createDesktopQueue({
    statePath: join(root, "legacy.json"),
    submissionsPath: join(root, "receipts"),
    client: {
      async request(method, params) {
        if (method === "thread/queue/list") return { data: [...queued], nextCursor: null };
        if (method === "thread/turns/list") return { data: [{ id: "active-turn", status: "inProgress" }] };
        if (method === "thread/queue/delete") {
          queued = queued.filter((entry) => entry.id !== params.queuedSubmissionId);
          return { deleted: true };
        }
        if (method === "turn/steer") throw Error("Response lost");
        return {};
      },
    },
  });
  const threadId = randomUUID();
  const [message] = await queue.list(threadId);
  const promote = () => queue.change(threadId, item.id, message.revision, undefined, {
    kind: "steer", targetRunId: "active-turn",
  });
  await assert.rejects(promote, /Delivery could not be confirmed/);
  // The native item is gone and the steer outcome is unknown; the retry must surface
  // the saved copy instead of claiming the queue item merely changed.
  await assert.rejects(promote, (error) => {
    assert.match(error.message, /A copy is saved on the Mac at .*receipts-promotions/);
    return true;
  });
});

const binary = resolveCodexBinary();
const codexAvailable = (() => {
  try {
    accessSync(binary, constants.X_OK);
    return true;
  } catch {
    return false;
  }
})();
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  throw new Error("Condition did not settle");
}
test(
  "real Codex: two active isolated turns survive queue submissions",
  { skip: codexAvailable ? false : `Codex CLI not found at ${binary}` },
  async () => {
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
    const { dispatch } = await import("../bridge/t3-desktop.mjs");
    await dispatch({ call: request }, queue, {
      type: "message.dispatch",
      threadId: a,
      messageId: randomUUID(),
      text: "Queued third turn",
      dispatchMode: { type: "queue_after_active" },
    });
    await queue.add(a, randomUUID(), [
      { type: "text", text: "Queued fourth turn" },
    ]);
    assert.equal(modelRequests.length, 2);
    assert.deepEqual(
      (await queue.list(a)).map((item) => item.text),
      ["Queued third turn", "Queued fourth turn"],
    );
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
  },
);

test("a null legacy queue state is treated as empty", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "mc-legacy-null-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, "state.json");
  await writeFile(statePath, "null");
  const queue = createDesktopQueue({
    statePath,
    submissionsPath: join(directory, "submissions"),
    client: { request: async () => ({ data: [], nextCursor: null }) },
  });
  assert.deepEqual(await queue.list("thread-1"), []);
});

test("cold catalog does not await older idle queue badges and refreshes when they arrive",async t=>{
  const root=await mkdtemp(join(tmpdir(),"ml-counts-"));
  const gate=Promise.withResolvers(), notified=Promise.withResolvers();
  const ids=Array.from({length:16},(_,i)=>String(i));
  const queue=createDesktopQueue({statePath:join(root,"state"),submissionsPath:join(root,"q"),
    client:{async request(_, {threadId}){
      if(threadId==="13") await gate.promise;
      return {data:["13","15"].includes(threadId)?[{id:threadId,input:[{type:"text",text:"ok"}]}]:[]};
    }}});
  t.after(async()=>{queue.close();await rm(root,{recursive:true,force:true});});
  const options={activeIds:new Set(["15"]),onDeferredCounts:notified.resolve};
  const first=await queue.counts(ids,options);
  assert.equal(first.get("15"),1);
  assert.equal(first.has("13"),false);
  gate.resolve();
  await notified.promise;
  assert.equal((await queue.counts(ids,options)).get("13"),1);
  assert.equal(first.has("13"),false);
});
