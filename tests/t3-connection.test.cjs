const assert = require("node:assert/strict");
const { once } = require("node:events");
const { test } = require("node:test");
const { randomUUID } = require("node:crypto");
const { serve } = require("@hono/node-server");
const { Hono } = require("hono");
const { WebSocket } = require("ws");

test("the Codex catalog lists desktop threads across model providers", async () => {
  const { shellSnapshot } = await import("../bridge/t3-desktop.mjs");
  const desktop = {
    async call(method, params) {
      if (method !== "thread/list") return { data: [] };
      const providers = params.modelProviders ?? ["openai"];
      return { data: ["openai", "openai_https"].filter((provider) =>
        providers.length === 0 || providers.includes(provider)
      ).map((provider) => ({
        id: provider, cwd: "/test", createdAt: 1, updatedAt: 1,
      })) };
    },
  };
  for (const archived of [false, true]) {
    const snapshot = await shellSnapshot(desktop, archived, "model", undefined, { indexed: true });
    assert.deepEqual(snapshot.threads.map((thread) => thread.id), ["openai", "openai_https"]);
  }
});

test("a chat shell counts live Codex subagents without opening the parent", async () => {
  const { shellSnapshot } = await import("../bridge/t3-desktop.mjs");
  const thread = (id, status, parentThreadId) => ({
    id, cwd: "/test", createdAt: 1, updatedAt: 1, status: { type: status }, parentThreadId,
  });
  const parents = [thread("chat", "idle"), thread("other", "active")];
  const direct = thread("child", "active", "chat");
  const nested = thread("nested", "active", "child");
  const completed = {
    ...thread("completed", "idle"),
    source: { subAgent: { thread_spawn: { parent_thread_id: "chat" } } },
  };
  const desktop = {
    async call(method, params) {
      if (method === "thread/list") return { data: parents };
      if (method === "thread/loaded/list") return params.cursor
        ? { data: [nested.id, completed.id, "unloaded"] }
        : { data: [parents[1].id, direct.id], nextCursor: "later" };
      if (method === "thread/read") {
        assert.equal(params.includeTurns, false);
        const child = [direct, nested, completed].find((row) => row.id === params.threadId);
        if (!child) throw Error("Thread unloaded");
        return { thread: child };
      }
      assert.equal(method, "thread/turns/list");
      assert.equal(params.itemsView, "notLoaded");
      return { data: [] };
    },
  };
  const queue = { counts: async () => new Map([["chat", 3]]) };
  const snapshot = () => shellSnapshot(desktop, false, "model", queue);
  const rows = (await snapshot()).threads;
  assert.deepEqual(rows.map((row) => [row.id, row.activeSubagentCount, row.queuedMessageCount]), [
    ["chat", 2, 3], ["other", undefined, undefined],
  ]);
  direct.status.type = "idle";
  assert.equal((await snapshot()).threads[0].activeSubagentCount, 1);
  nested.status.type = "idle";
  assert.equal((await snapshot()).threads[0].activeSubagentCount, undefined);
});

test("the initial mobile snapshot includes two turns before the older history cursor", async () => {
  const { detailSnapshot } = await import("../bridge/t3-desktop.mjs");
  const thread = { id: "test", cwd: "/test", createdAt: 1, updatedAt: 3 };
  const turns = [3, 2, 1].map((time) => ({
    id: `turn-${time}`, startedAt: time, completedAt: time, status: "completed",
    items: [{ id: `reply-${time}`, type: "agentMessage", text: `Reply ${time}` }],
  }));
  const requests = [];
  const desktop = {
    async call(method, input) {
      if (method === "thread/read") return { thread };
      assert.equal(method, "thread/turns/list");
      requests.push(input);
      return input.cursor
        ? { data: turns.slice(2), nextCursor: null }
        : { data: turns.slice(0, input.limit), nextCursor: "older" };
    },
  };
  const queue = { list: async () => [] };
  const options = { bounded: true, deferMedia: true };
  const first = await detailSnapshot(desktop, queue, thread.id, "model", options);
  assert.deepEqual(first.projection.messages.map((message) => message.text), ["Reply 2", "Reply 3"]);
  assert.equal(first.historyCursor, "older");
  const earlier = await detailSnapshot(desktop, queue, thread.id, "model", {
    ...options, cursor: first.historyCursor,
  });
  assert.deepEqual(earlier.projection.messages.map((message) => message.text), ["Reply 1"]);
  assert.equal(earlier.hasMoreHistory, false);
  assert.deepEqual(requests.map(({ cursor, limit }) => [cursor, limit]), [[null, 2], ["older", 4]]);
});

test("a queue failure does not hide the thread detail", async () => {
  const { detailSnapshot } = await import("../bridge/t3-desktop.mjs");
  const thread = { id: "test", cwd: "/test", createdAt: 1, updatedAt: 2 };
  const turns = [{
    id: "turn-1", startedAt: 1, completedAt: 1, status: "completed",
    items: [{ id: "message-1", type: "agentMessage", text: "Hi" }],
  }];
  const desktop = {
    async call(method) {
      if (method === "thread/read") return { thread };
      return { data: [...turns], nextCursor: null };
    },
  };
  const queue = { list: async () => { throw Error("user message queue is unavailable"); } };
  const snapshot = await detailSnapshot(desktop, queue, thread.id, "model", { bounded: true });
  assert.deepEqual(snapshot.projection.messages.map((message) => message.text), ["Hi"]);
});

test("new Codex chat validates and sends the model and effort before running its first message", async () => {
  const { installNativeHost } = await import("../bridge/t3-connection.mjs");
  const { threadShell } = await import("../bridge/t3-desktop.mjs");
  const thread = { id: "test", cwd: "/test", createdAt: 1, updatedAt: 1 };
  const sent = [];
  const app = new Hono();
  installNativeHost(app, {
    key: "test",
    openDesktop: () => ({
      close() {},
      async call(method, params) {
        if (method === "model/list") return { data: [{
          id: "model", defaultReasoningEffort: "low", isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "high" }],
        }] };
        if (method === "thread/list") return { data: [thread] };
        if (method === "thread/turns/list" || method === "thread/loaded/list") return { data: [] };
        sent.push([method, params]);
        return { thread };
      },
    }),
  });
  const descriptor = await (await app.request("/.well-known/t3/environment")).json();
  assert.equal(descriptor.serverVersion, require("../package.json").version);
  assert.equal(descriptor.capabilities.shellThreadFamilies, false);
  assert.equal(descriptor.capabilities.shellOlderSettled, false);
  const requestId = randomUUID();
  const body = { requestId, projectId: threadShell(thread).projectId, text: "hello", model: "model" };
  const create = (fields) => app.request("/api/mobilecodex/threads", {
    method: "POST", body: JSON.stringify({ ...body, ...fields }),
  });
  assert.equal((await create({ requestId: randomUUID(), effort: "ultra" })).status, 400);
  assert.deepEqual(await (await create({ effort: "high" })).json(), { threadId: thread.id });
  assert.deepEqual(await (await create({ effort: "high" })).json(), { threadId: thread.id });
  assert.equal((await create({ effort: "low" })).status, 409);
  assert.equal((await create({ effort: "high", runtimeMode: "full-access" })).status, 409);
  assert.equal((await create({ requestId: randomUUID(), runtimeMode: "invalid" })).status, 400);
  const otherId = randomUUID();
  assert.equal((await create({ requestId: otherId, runtimeMode: "approval-required" })).status, 200);
  assert.deepEqual(sent.splice(2), [
    ["thread/start", { cwd: thread.cwd, model: "model", permissions: ":read-only", approvalPolicy: "on-request", approvalsReviewer: "user" }],
    ["turn/start", { threadId: thread.id, clientUserMessageId: otherId, model: "model",
      input: [{ type: "text", text: "hello" }] }],
  ]);
  assert.deepEqual(sent, [
    ["thread/start", { cwd: thread.cwd, model: "model" }],
    ["turn/start", {
      threadId: thread.id, clientUserMessageId: requestId, model: "model", effort: "high",
      input: [{ type: "text", text: "hello" }],
    }],
  ]);
});

test("forking a Codex chat returns the desktop's new ID and retries reuse it", async () => {
  const { installNativeHost } = await import("../bridge/t3-connection.mjs");
  const app = new Hono();
  const threadId = randomUUID();
  const requestId = randomUUID();
  const target = randomUUID();
  let calls = 0;
  installNativeHost(app, { key: "test", openDesktop: () => ({
    close() {},
    async call(method, params) {
      assert.equal(method, "thread/fork");
      assert.deepEqual(params, { threadId, excludeTurns: true });
      calls++;
      return { thread: { id: target } };
    },
  }) });
  const fork = (id) => app.request(`/api/mobilecodex/threads/${id}/fork`, {
    method: "POST", body: JSON.stringify({ requestId }),
  });
  assert.deepEqual(await (await fork(threadId)).json(), { threadId: target });
  assert.deepEqual(await (await fork(threadId)).json(), { threadId: target });
  assert.equal((await fork(randomUUID())).status, 409);
  const nullBody = await app.request(`/api/mobilecodex/threads/${threadId}/fork`, {
    method: "POST", body: "null",
  });
  assert.equal(nullBody.status, 400);
  assert.equal(calls, 1);
});

test("changing a Codex chat model applies native thread settings, including to a closed chat", async () => {
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
  const threadId = randomUUID();
  const calls = [];
  const client = { async call(method, params) {
    calls.push([method, params]);
    if (method === "thread/read") return { thread: { id: threadId, status: { type: "notLoaded" } } };
  } };
  await dispatch(client, null, {
    type: "thread.model-selection.set", threadId,
    modelSelection: { instanceId: "codex", model: "alternative", options: [{ id: "reasoningEffort", value: "high" }] },
  });
  assert.deepEqual(calls, [
    ["thread/read", { threadId, includeTurns: false }],
    ["thread/resume", { threadId, excludeTurns: true }],
    ["thread/settings/update", { threadId, model: "alternative", effort: "high" }],
  ]);
});

test("the mobile host saves the requested Codex effort and resets it to the selected model's default", async (t) => {
  const { installNativeHost } = await import("../bridge/t3-connection.mjs");
  const threadId = randomUUID();
  const applied = [];
  const app = new Hono();
  const upgrade = installNativeHost(app, { key: "test", openDesktop: () => ({
    close() {},
    async call(method, params) {
      if (method === "model/list") return { data: [{ id: "alternative", isDefault: true,
        defaultReasoningEffort: "low", supportedReasoningEfforts: ["low", "high"].map(reasoningEffort => ({ reasoningEffort })),
      }] };
      if (method === "thread/read") return { thread: { id: threadId, status: { type: "active" } } };
      if (method !== "thread/resume") applied.push([method, params]);
      return {};
    },
  }) });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  server.on("upgrade", upgrade);
  await once(server, "listening");
  const { port } = server.address();
  const ticket = await fetch(`http://127.0.0.1:${port}/api/auth/websocket-ticket/rpc`, { method: "POST" });
  const { ticket: wsTicket } = await ticket.json();
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${wsTicket}`);
  t.after(() => socket.terminate());
  await once(socket, "open");
  async function command(type, options, extra = {}) {
    const id = randomUUID();
    const reply = once(socket, "message", { signal: AbortSignal.timeout(5_000) });
    socket.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload: {
      type, threadId, commandId: id,
      modelSelection: { instanceId: "codex", model: "alternative", options },
      ...extra,
    } }));
    const [frame] = await reply;
    return JSON.parse(frame).exit;
  }
  assert.equal((await command("thread.model-selection.set", [{ id: "reasoningEffort", value: "high" }]))._tag, "Success");
  assert.equal((await command("thread.model-selection.set", [{ id: "reasoningEffort", value: "unsupported" }]))._tag, "Failure");
  assert.equal((await command("thread.model-selection.set", []))._tag, "Success");
  const messageId = randomUUID();
  assert.equal((await command("message.dispatch", [], {
    messageId, text: "ok", dispatchMode: { type: "start_immediately" },
  }))._tag, "Success");
  assert.deepEqual(applied, [
    ["thread/settings/update", { threadId, model: "alternative", effort: "high" }],
    ["thread/settings/update", { threadId, model: "alternative", effort: "low" }],
    ["thread/turns/list", { threadId, limit: 1 }],
    ["turn/start", { threadId, model: "alternative", clientUserMessageId: messageId,
      input: [{ type: "text", text: "ok" }] }],
  ]);
});

test("the Mac confirms the interrupted Codex turn before restarting it", async () => {
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
  const threadId = randomUUID();
  const calls = [];
  let status = "inProgress";
  const client = { async call(method, payload) {
    calls.push([method, payload]);
    if (method === "thread/turns/list") return { data: [{ id: "previous", status }] };
    if (method === "turn/interrupt") status = "interrupted";
  } };
  const command = { type: "message.dispatch", threadId, messageId: randomUUID(), text: "Try again",
    dispatchMode: { type: "restart_active", targetRunId: "previous" } };
  await dispatch(client, null, command);
  assert.deepEqual(calls.map(([method]) => method), ["thread/resume", "thread/turns/list", "turn/interrupt",
    "thread/turns/list", "turn/start"]);
  assert.equal(calls.at(-1)[1].clientUserMessageId, command.messageId);
});

test("steer requests carry the client message id so a retry is not applied twice", async () => {
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
  const threadId = randomUUID();
  const calls = [];
  const client = { async call(method, payload) {
    calls.push([method, payload]);
    if (method === "thread/turns/list") return { data: [{ id: "active-turn", status: "inProgress" }] };
  } };
  const steerActive = { type: "message.dispatch", threadId, messageId: randomUUID(), text: "Steer",
    dispatchMode: { type: "steer_active", targetRunId: "active-turn" } };
  const steerImmediate = { type: "message.dispatch", threadId, messageId: randomUUID(), text: "Steer later",
    deliveryIntent: "steer", dispatchMode: { type: "start_immediately" } };
  await dispatch(client, null, steerActive);
  await dispatch(client, null, steerImmediate);
  const steers = calls.filter(([method]) => method === "turn/steer");
  assert.deepEqual(steers.map(([, payload]) => payload), [
    { threadId, expectedTurnId: "active-turn", clientUserMessageId: steerActive.messageId,
      input: [{ type: "text", text: "Steer" }] },
    { threadId, expectedTurnId: "active-turn", clientUserMessageId: steerImmediate.messageId,
      input: [{ type: "text", text: "Steer later" }] },
  ]);
});

test("Claude remains available when Codex is offline and the native socket reconnects to Codex", { timeout: 8000 }, async (t) => {
  const { installNativeHost } = await import("../bridge/t3-connection.mjs");
  const { threadShell } = await import("../bridge/t3-desktop.mjs");
  const app = new Hono();
  const cwd = "/fixture";
  const codexId = randomUUID();
  const claudeThread = threadShell({ id: "claude:chat", cwd, createdAt: 1, updatedAt: 1, providerInstanceId: "claudeAgent" });
  const project = { id: claudeThread.projectId, workspaceRoot: cwd, title: "Fixture" };
  const desktopConnections = [];
  let desktopOnline = false;
  const upgrade = installNativeHost(app, {
    key: "test",
    claude: {
      catalog: async () => ({ threads: [claudeThread], projects: [project] }),
      providerInfo: () => ({ instanceId: "claudeAgent", checkedAt: "now" }),
      onCatalogChange: () => () => {},
      revision: () => 1,
    },
    queue: { list: async () => [] },
    openDesktop: (_event, closed) => {
      const connection = {
        disconnected: !desktopOnline,
        close() { if (!this.disconnected) this.disconnected = true; closed?.(); },
        async call(method) {
          if (this.disconnected) throw Error("Codex unavailable");
          if (method === "model/list") return { data: [{ id: "codex", isDefault: true }] };
          if (method === "thread/read") return { thread: { id: codexId, cwd, createdAt: 1, updatedAt: 1 } };
          return { data: [] };
        },
      };
      desktopConnections.push(connection);
      return connection;
    },
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  server.on("upgrade", upgrade);
  t.after(() => server.close());
  await once(server, "listening");
  const origin = "127.0.0.1:" + server.address().port;
  const ticket = await (await fetch("http://" + origin + "/api/auth/websocket-ticket/rpc", { method: "POST" })).json();
  const ws = new WebSocket("ws://" + origin + "/ws?wsTicket=" + ticket.ticket);
  t.after(() => ws.terminate());
  await once(ws, "open");
  async function call(id, tag, payload = {}) {
    ws.send(JSON.stringify({ _tag: "Request", id, tag, payload }));
    while (true) {
      const [raw] = await once(ws, "message", { signal: AbortSignal.timeout(3000) });
      const message = JSON.parse(raw);
      if (message.requestId === id) return message.exit ?? message.values[0];
    }
  }
  const offlineSocket = desktopConnections[0];
  const config = await call("config", "server.getConfig");
  assert.equal(config._tag, "Success");
  assert.equal(config.value.providers[0].status, "warning");
  const shell = await call("shell", "orchestration.getArchivedShellSnapshot");
  assert.equal(shell._tag, "Success");
  assert.equal(shell.value.threads[0].id, claudeThread.id);
  offlineSocket.close();
  desktopOnline = true;
  const restored = await call("restored", "orchestration.getThreadProjection", { threadId: codexId });
  assert.equal(restored._tag, "Success");
  assert.equal(restored.value.thread.id, codexId);
});

test("bounded child interactions stay navigable and independent provider tasks never merge", async () => {
  const { projectTurns } = await import("../bridge/t3-desktop.mjs");
  const projection = projectTurns({ id: "parent", createdAt: 1, updatedAt: 3 }, [{
    id: "turn", startedAt: 1, completedAt: 3, status: "completed", items: [
      { id: "interaction", type: "subAgentActivity", kind: "interacted", agentThreadId: "child" },
      { id: "first", type: "providerSubagent", status: "completed", prompt: "Review" },
      { id: "second", type: "providerSubagent", status: "completed", prompt: "Review", childThreadId: "other" },
    ],
  }], []);
  assert.deepEqual(projection.subagents.map(agent => agent.childThreadId), ["child", null, "other"]);
});

test("Codex projects child statuses and links from both app-server event formats", async () => {
  const { projectTurns, threadShell } = await import("../bridge/t3-desktop.mjs");
  const thread = { id: "parent", createdAt: 1, updatedAt: 3 };
  const projection = projectTurns(thread, [{
    id: "turn", startedAt: 1, completedAt: 3, status: "completed", items: [
      { id: "legacy", type: "collabAgentToolCall", tool: "spawnAgent",
        receiverThreadIds: ["child-a"], prompt: "Review" },
      { id: "start", type: "subAgentActivity", kind: "started", agentThreadId: "child-b",
        agentPath: "/root/testing", model: "model", reasoningEffort: "high", startedAtMs: 1100 },
      { id: "finish", type: "subAgentActivity", kind: "completed", agentThreadId: "child-b",
        completedAtMs: 2400 },
      { id: "wait", type: "collabAgentToolCall", tool: "wait", receiverThreadIds: ["child-a"],
        agentsStates: { "child-a": { status: "errored", message: "Unable to review" } } },
    ],
  }], []);
  assert.deepEqual(projection.turnItems.map(item => [item.type, item.status, item.childThreadId]), [
    ["subagent", "failed", "child-a"], ["subagent", "completed", "child-b"],
  ]);
  assert.equal(projection.subagents[0].result, "Unable to review");
  assert.equal(projection.subagents[1].title, "/root/testing");
  assert.equal(projection.subagents[1].completedAt, new Date(2400).toISOString());
  assert.equal(projection.subagents[1].modelSelection.options[0].value, "high");
  const child = { ...thread, id: "child-b", sessionId: "child-b", parentThreadId: thread.id };
  assert.deepEqual(threadShell(child).lineage, {
    rootThreadId: thread.id, parentThreadId: thread.id, relationshipToParent: "subagent",
  });
  const childProjection = projectTurns(child, [{
    id: "child-turn", startedAt: 1, completedAt: 3, status: "completed", items: [],
  }], []);
  assert.equal(childProjection.nodes[0].kind, "root_turn");
  assert.equal(childProjection.nodes[0].status, "completed");
});

test("a mobile shell sees one pending review and forwards the decision to its owner", { timeout: 8_000 }, async (t) => {
  const { installNativeHost } = await import("../bridge/t3-connection.mjs");
  const desktopSockets = [];
  const answers = [];
  const app = new Hono();
  const upgrade = installNativeHost(app, {
    key: "test",
    openDesktop(onEvent) {
      if (onEvent) desktopSockets.push(onEvent);
      return {
        close() {},
        respond(id, answer) { answers.push({ owner: onEvent, id, answer }); },
        async call(method) {
          if (method === "model/list") return { data: [{ id: "codex", isDefault: true }] };
          if (method === "thread/list") {
            return { data: [{ id: "chat", cwd: "/test", createdAt: 1, updatedAt: 1 }] };
          }
          return { data: [] };
        },
      };
    },
  });
  const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  server.on("upgrade", upgrade);
  await once(server, "listening");
  const origin = "127.0.0.1:" + server.address().port;
  async function connect() {
    const { ticket } = await (await fetch("http://" + origin + "/api/auth/websocket-ticket/rpc", {
      method: "POST",
    })).json();
    const ws = new WebSocket("ws://" + origin + "/ws?wsTicket=" + ticket);
    t.after(() => ws.terminate());
    await once(ws, "open");
    return ws;
  }

  await connect();
  const reader = await connect();
  const frames = [];
  reader.on("message", (raw) => {
    const frame = JSON.parse(raw);
    frames.push(...(frame.values ?? [frame]));
    reader.emit("frames");
  });
  async function frame(predicate) {
    while (!frames.some(predicate)) await once(reader, "frames", { signal: AbortSignal.timeout(5_000) });
    return frames.find(predicate);
  }
  reader.send(JSON.stringify({
    _tag: "Request", id: "shell", tag: "orchestration.subscribeShell",
    payload: { requestCompletionMarker: true },
  }));
  await frame((value) => value.kind === "synchronized");

  const request = {
    id: 42,
    method: "item/commandExecution/requestApproval",
    params: { threadId: "chat", command: "test" },
  };
  desktopSockets[0](request);
  desktopSockets[0](request);
  const notice = await frame((value) => value.kind === "thread.updated" && value.thread.pendingRuntimeRequest);
  assert.deepEqual(
    { ...notice.thread.pendingRuntimeRequest, createdAt: "timestamp" },
    { id: "42", kind: "command", createdAt: "timestamp" },
  );
  reader.send(JSON.stringify({
    _tag: "Request", id: "answer", tag: "orchestration.dispatchCommand",
    payload: { type: "runtime-request.respond", threadId: "chat", requestId: "42", decision: "accept" },
  }));
  assert.equal((await frame((value) => value.requestId === "answer")).exit._tag, "Success");
  assert.deepEqual(answers, [{ owner: desktopSockets[0], id: 42, answer: { decision: "accept" } }]);
  await frame((value) => value.kind === "thread.updated" && value.thread.pendingRuntimeRequest === null);
});

test("thread.delete only removes a side chat that was never used", async () => {
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
  const threadId = randomUUID();
  const run = async (turns) => {
    const calls = [];
    const desktop = {
      async call(method, params) {
        calls.push(method);
        if (method === "thread/read") return { thread: { id: threadId, turns } };
        return {};
      },
    };
    await dispatch(desktop, { list: async () => [] }, {
      type: "thread.delete", threadId, onlyIfUnused: true,
    });
    return calls;
  };
  assert.deepEqual(await run([{ id: "turn-1" }]), ["thread/read"]);
  assert.deepEqual(await run([]), ["thread/read", "thread/delete"]);
});

test("message dispatch validates the delivery mode and queued model and reasoning effort before side effects", async () => {
  const { dispatch } = await import("../bridge/t3-desktop.mjs");
  const threadId = randomUUID();
  const calls = [];
  const desktop = {
    async call(method, params) {
      calls.push([method, params]);
      if (method === "thread/read") return { thread: { id: threadId, model: "model-a", reasoningEffort: "medium" } };
      return {};
    },
  };
  const queued = [];
  const queue = { add: async (...args) => queued.push(args) };

  await assert.rejects(dispatch(desktop, queue, {
    type: "message.dispatch", threadId, messageId: "message-1", text: "hi",
  }), /Unsupported delivery mode/);
  assert.deepEqual(calls, []);

  await assert.rejects(dispatch(desktop, queue, {
    type: "message.dispatch", threadId, messageId: "message-1", text: "hi",
    modelSelection: { model: "model-b" },
    dispatchMode: { type: "queue_after_active" },
  }), /cannot change the model/);
  await assert.rejects(dispatch(desktop, queue, {
    type: "message.dispatch", threadId, messageId: "message-1", text: "hi",
    modelSelection: { model: "model-a", options: [{ id: "reasoningEffort", value: "high" }] },
    explicitQueue: true,
  }), /cannot change reasoning effort/);
  assert.deepEqual(queued, []);

  await dispatch(desktop, queue, {
    type: "message.dispatch", threadId, messageId: "message-1", text: "hi",
    modelSelection: { model: "model-a", options: [{ id: "reasoningEffort", value: "medium" }] },
    dispatchMode: { type: "queue_after_active" },
  });
  assert.deepEqual(queued, [[threadId, "message-1", [{ type: "text", text: "hi" }]]]);
});

test("an image-only queued message gets a visible label", async () => {
  const { getQueueMessage } = require("../bridge/desktop-queue.cjs");
  assert.equal(getQueueMessage({
    id: "queued-1", input: [{ type: "localImage", path: "/tmp/capture.png" }],
  }).text, "[图片]");
  assert.equal(getQueueMessage({
    id: "queued-2",
    input: [{ type: "localImage", path: "/tmp/a.png" }, { type: "localImage", path: "/tmp/b.png" }],
  }).text, "[图片 ×2]");
});

test("projectTurns merges pending spawnAgent subagents once receiverThreadId arrives", async () => {
  const { projectTurns } = await import("../bridge/t3-desktop.mjs");
  const parentId = randomUUID();
  const childId = randomUUID();
  const thread = {
    id: parentId,
    cwd: "/tmp/project",
    createdAt: 1_776_000_000,
    updatedAt: 1_776_000_010,
    status: { type: "active", activeFlags: [] },
    model: "gpt-5.4",
  };
  const projection = projectTurns(thread, [{
    id: "turn-1",
    status: "inProgress",
    startedAt: 1_776_000_000,
    items: [
      {
        id: "call-spawn",
        type: "collabAgentToolCall",
        tool: "spawnAgent",
        status: "inProgress",
        prompt: "Audit bridge",
        senderThreadId: parentId,
        receiverThreadIds: [],
        agentsStates: {},
      },
      {
        id: "call-wait",
        type: "collabAgentToolCall",
        tool: "wait",
        status: "inProgress",
        senderThreadId: parentId,
        receiverThreadIds: [childId],
        agentsStates: { [childId]: { status: "in_progress" } },
      },
    ],
  }], [], "gpt-5.4");

  assert.equal(projection.subagents.length, 1);
  assert.equal(projection.subagents[0].childThreadId, childId);
  assert.equal(projection.subagents[0].status, "running");
  assert.equal(projection.subagents[0].prompt, "Audit bridge");
  assert.equal(projection.turnItems.length, 1);
  assert.equal(projection.turnItems[0].childThreadId, childId);
  assert.equal(projection.turnItems[0].status, "running");
});

test("unbounded thread detail stops on a cycle of history cursors", async () => {
  const { detailSnapshot } = await import("../bridge/t3-desktop.mjs");
  const cursors = [];
  const nextCursor = new Map([[null, "a"], ["a", "b"], ["b", "a"]]);
  const client = {
    async call(method, { cursor }) {
      if (method === "thread/read") return { thread: { id: "thread" } };
      assert.equal(method, "thread/turns/list");
      assert.ok(cursors.length < 3, "each cursor should be requested once");
      cursors.push(cursor);
      return { data: [], nextCursor: nextCursor.get(cursor) };
    },
  };
  await assert.rejects(detailSnapshot(client, { list: async () => [] }, "thread"), /repeated a thread history cursor/);
  assert.deepEqual(cursors, [null, "a", "b"]);
});

test("Codex applies all four permission profiles and reads native policies without guessing full access", async () => {
  const { dispatch, threadShell } = await import("../bridge/t3-desktop.mjs");
  const threadId = randomUUID();
  const calls = [];
  const client = { async call(method, params) {
    calls.push([method, params]);
    return { thread: { id: threadId, status: { type: "notLoaded" } } };
  } };
  for (const [runtimeMode, permissions, type, approvalPolicy, approvalsReviewer] of [
    ["approval-required", ":read-only", "readOnly", "on-request", "user"],
    ["auto-accept-edits", ":workspace", "workspaceWrite", "on-request", "user"],
    ["auto", ":workspace", "workspaceWrite", "on-request", "auto_review"],
    ["full-access", ":danger-full-access", "dangerFullAccess", "never", "user"],
  ]) {
    await dispatch(client, null, { type: "thread.runtime-mode.set", threadId, runtimeMode });
    assert.deepEqual(calls.pop(), ["thread/settings/update", { threadId, permissions, approvalPolicy, approvalsReviewer }]);
    assert.equal(calls.pop()[0], "thread/resume");
    assert.equal(threadShell({ id: threadId, sandboxPolicy: { type }, approvalPolicy, approvalsReviewer }).runtimeMode, runtimeMode);
  }
  await assert.rejects(dispatch(client, null, { type: "thread.runtime-mode.set", threadId, runtimeMode: "unknown" }), /unavailable/);
});

test("Codex catalog reads stored sandbox policies and prioritizes live reviewer changes", async (t) => {
  const { DatabaseSync } = require("node:sqlite");
  const { join } = require("node:path");
  const { mkdtempSync, rmSync } = require("node:fs");
  const { applyCodexPermissions, observeCodexPermissions } = await import("../bridge/codex-permissions.mjs");
  const home = mkdtempSync(join(require("node:os").tmpdir(), "ml-mode-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, sandbox_policy TEXT)");
  const id = randomUUID();
  db.prepare("INSERT INTO threads VALUES (?, ?)").run(id, JSON.stringify({ type: "disabled" }));
  db.close();
  const row = { id };
  applyCodexPermissions([row], home);
  assert.equal(row.runtimeMode, "full-access");
  observeCodexPermissions(id, { sandboxPolicy: { type: "workspaceWrite" }, approvalsReviewer: "auto_review" });
  applyCodexPermissions([row], home);
  assert.equal(row.runtimeMode, "auto");
  row.status = { type: "notLoaded" };
  applyCodexPermissions([row], home);
  assert.equal(row.runtimeMode, "full-access");
});
