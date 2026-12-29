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
  const { createRpcSocket } = await import("../bridge/native-host/rpc.mjs");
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
  const { createRpcSocket } = await import("../bridge/native-host/rpc.mjs");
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

test("subscribeThread sends domain events after the first snapshot", async () => {
  const { createRpcSocket } = await import("../bridge/native-host/rpc.mjs");
  const threadId = "22222222-2222-4222-8222-222222222222";
  const detailWatchers = new Map();
  let text = "hello";
  const { createDetailFingerprints } = await import("../bridge/native-host/detail-fingerprints.mjs");
  const fp = createDetailFingerprints({ compactSnapshot: x => x });
  let reads = 0;
  const projection = () => {
    const updatedAt = `2026-01-01T00:00:0${Math.min(reads, 2)}.000Z`;
    const item = {
      id: "item-1", ordinal: 0, runId: "run-1", type: "assistant_message",
      text, status: "running",
    };
    return {
      thread: { id: threadId, updatedAt },
      updatedAt,
      runs: [{ id: "run-1", ordinal: 1, status: "running" }],
      attempts: [], nodes: [], subagents: [], providerSessions: [], providerThreads: [],
      providerTurns: [], runtimeRequests: [], messages: [], plans: [], turnItems: [item],
      checkpointScopes: [], checkpoints: [], contextHandoffs: [], contextTransfers: [],
      visibleTurnItems: [{
        position: 0, visibility: "local", sourceThreadId: threadId,
        sourceItemId: item.id, item,
      }],
    };
  };
  const rpc = createRpcSocket({
    takeTicket: () => true,
    detailWatchers,
    catalogWatchers: new Set(),
    requestSources: new Map(),
    refreshRequestWatchers: () => {},
    bridgeFor: () => null,
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    ...fp,
    compactSnapshot: (value) => value,
    catalog: { since: () => null },
    detail: async () => ({ snapshotSequence: ++reads, projection: projection() }),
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
    assert.equal(messages.filter((message) =>
      message._tag === "Chunk" && message.values?.some((value) => value.kind === "snapshot")
    ).length, 1);

    text = "hello world";
    for (const schedule of detailWatchers.get(threadId) ?? []) schedule();
    await waitFor(() => messages.some((message) =>
      message._tag === "Chunk" && message.values?.some((value) =>
        value.kind === "event" && value.event?.type === "turn-item.updated" &&
        value.event.payload?.text === "hello world")));
    const events = messages
      .filter((message) => message._tag === "Chunk")
      .flatMap((message) => message.values)
      .filter((value) => value.kind === "event");
    assert.ok(events.every((value) => Number.isInteger(value.sequence) && value.sequence > 1));
    assert.equal(messages.filter((message) =>
      message._tag === "Chunk" && message.values?.some((value) => value.kind === "snapshot")
    ).length, 1);
    ws.send(JSON.stringify({ _tag: "Interrupt", requestId: "sub" }));
    await waitFor(() => !detailWatchers.has(threadId));
    messages.length = 0;
    ws.send(JSON.stringify({
      _tag: "Request", id: "resume", tag: "orchestration.subscribeThread",
      payload: { threadId, afterSequence: events.at(-1).sequence, requestCompletionMarker: true },
    }));
    await waitFor(() => messages.some(m => m.values?.some(v => v.kind === "synchronized")));
    assert.deepEqual(messages.flatMap(m => m.values ?? []).map(v => v.kind), ["synchronized"]);
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
    rpc.close();
  }
});

test("the public token endpoint rejects oversized bodies before reading them", async () => {
  const { Hono } = require("hono");
  const { installAuthRoutes } = await import("../bridge/native-host/auth.mjs");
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

test("token rate limits are per client and the public descriptor hides the hostname", async () => {
  const { Hono } = require("hono");
  const { installAuthRoutes } = await import("../bridge/native-host/auth.mjs");
  const app = new Hono();
  installAuthRoutes(app, {
    key: "k".repeat(40),
    matches: () => false,
    nativeToken: "native-token",
    environment: { environmentId: "env-test", label: "secret-hostname", platform: { os: "darwin" } },
  });
  const descriptor = await (await app.request("/.well-known/t3/environment")).json();
  assert.equal(descriptor.label, "Mac");
  assert.equal(descriptor.environmentId, "env-test");
  const attempt = (remoteAddress) => app.request("/oauth/token", {
    method: "POST", body: "grant_type=nope",
  }, { incoming: { socket: { remoteAddress } } });
  for (let index = 0; index < 30; index += 1) await attempt("198.51.100.10");
  assert.equal((await attempt("198.51.100.10")).status, 429);
  assert.equal((await attempt("203.0.113.20")).status, 403);
});

test("pairing applies the request limit independently to each socket peer", async () => {
  const { Hono } = require("hono");
  const { installPairRoute } = await import("../bridge/native-host/auth.mjs");
  const app = new Hono();
  installPairRoute(app, { matches: () => false });
  const pair = (remoteAddress) => app.request("/api/pair", {
    method: "POST", headers: { "x-forwarded-for": "198.51.100.1" }, body: "{}",
  }, { incoming: { socket: { remoteAddress } } });

  for (let index = 0; index < 20; index += 1) {
    assert.equal((await pair("192.0.2.1")).status, 403);
  }
  assert.equal((await pair("192.0.2.1")).status, 429);
  assert.equal((await pair("192.0.2.2")).status, 403);
});

test("server config streams share a slow probe without blocking first config and obey the cap", async () => {
  const probe = Promise.withResolvers();
  let calls=0;
  let codexModels = [];
  const { createRpcSocket } = await import("../bridge/native-host/rpc.mjs");
  const rpc = createRpcSocket({
    takeTicket: () => true,
    catalogWatchers: new Set(),
    detailWatchers: new Map(),
    configWatchers: new Set(),
    requestSources: new Map(),
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    models: async () => codexModels,
    invalidateModels: () => {},
    privateEndpoints: () => [],
    gemini: {probe:()=>{calls++;return probe.promise;},providerInfo:()=>({instanceId:"gemini"})},
    withUsageLimits: (providers) => providers,
    environment: { environmentId: "env-test", label: "Test", platform: { os: "test", arch: "test" } },
    auth: { sessionCookieName: "mc_owner" },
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
    for (let index = 0; index < 33; index += 1) {
      ws.send(JSON.stringify({ _tag: "Request", id: "cfg-" + index, tag: "subscribeServerConfig", payload: {} }));
    }
    await waitFor(() => messages.some((message) =>
      message._tag === "Exit" && message.requestId === "cfg-32" && message.exit?._tag === "Failure"), 5000);
    assert.equal(messages.filter((message) =>
      message._tag === "Chunk" && message.values?.some((value) => value.type === "snapshot")
    ).length, 32);
    assert.equal(calls,1);
    probe.resolve();
    await waitFor(()=>messages.some(m=>m.values?.some(v=>v.type==="providerStatuses")));
    codexModels = [{ slug: "recovered" }];
    ws.send(JSON.stringify({
      _tag: "Request", id: "refresh", tag: "server.refreshProviders", payload: { refreshModels: true },
    }));
    await waitFor(() => messages.some((message) =>
      message.requestId === "cfg-0" && message.values?.some((value) =>
        value.type === "providerStatuses" && value.payload.providers.some((provider) =>
          provider.instanceId === "codex" && provider.models[0]?.slug === "recovered"))));
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
    rpc.close();
  }
});

test("catalog sync reflects bridge revision changes immediately and allows archived workspaces", async (t) => {
  const { mkdtempSync, rmSync } = require("node:fs");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const { createCatalogSync } = await import("../bridge/native-host/catalog.mjs");
  const archivedDir = mkdtempSync(join(tmpdir(), "mobilecodex-archived-ws-"));
  t.after(() => rmSync(archivedDir, { recursive: true, force: true }));

  let rev = 1;
  let title = "Initial Title";
  const claude = {
    revision: () => rev,
    onCatalogChange: () => {},
    catalog: async (archived = false) => archived
      ? { threads: [{ id: "claude:arch", worktreePath: archivedDir }], projects: [{ id: "p-arch", workspaceRoot: archivedDir }] }
      : { threads: [{ id: "claude:1", title, updatedAt: "2026-12-08T00:00:00.000Z" }], projects: [] },
  };
  const sync = createCatalogSync({
    openDesktop: () => ({ close() {} }),
    requestSources: new Map(),
    readCatalogShell: async () => ({ threads: [], projects: [] }),
    claude,
    configWatchers: new Set(),
  });
  t.after(() => sync.close());

  const first = await sync.readCatalog();
  assert.equal(first.threads[0]?.title, "Initial Title");

  rev = 2;
  title = "Updated Title";
  const second = await sync.readCatalog();
  assert.equal(second.threads[0]?.title, "Updated Title");

  const resolved = await sync.knownWorkspace(archivedDir);
  assert.ok(resolved.endsWith(archivedDir.split("/").pop()));
});

test("thread.visit short-circuits cleanly and refreshes catalog watchers even when thread is unavailable", async () => {
  const { createRpcSocket } = await import("../bridge/native-host/rpc.mjs");
  const recorded = [];
  let invalidated = 0;
  let refreshedCatalog = 0;
  let notifiedDetail = 0;
  const threadId = "claude:33333333-3333-4333-8333-333333333333";
  const detailWatchers = new Map([[threadId, new Set([() => { notifiedDetail += 1; }])]]);
  const rpc = createRpcSocket({
    takeTicket: () => true,
    detailWatchers,
    catalogWatchers: new Set(),
    refreshCatalogWatchers: () => { refreshedCatalog += 1; },
    requestSources: new Map(),
    refreshRequestWatchers: () => {},
    isBridgeThread: (id) => id.startsWith("claude:"),
    bridgeFor: () => ({ dispatch: async () => { throw Error("should not call bridge.dispatch"); } }),
    openDesktop: () => ({ call: async () => { throw Error("should not call desktop"); }, close() {} }),
    visits: { record: (id, visitedAt) => recorded.push({ id, visitedAt }) },
    catalog: { since: () => null, invalidate: () => { invalidated += 1; } },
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
    const visitedAt = "2026-12-11T06:00:00.000Z";
    ws.send(JSON.stringify({
      _tag: "Request",
      id: "visit-1",
      tag: "orchestration.dispatchCommand",
      payload: { type: "thread.visit", threadId, visitedAt },
    }));
    await waitFor(() => messages.some((m) => m._tag === "Exit" && m.requestId === "visit-1"));
    const exit = messages.find((m) => m._tag === "Exit" && m.requestId === "visit-1");
    assert.equal(exit.exit._tag, "Success");
    assert.deepEqual(recorded, [{ id: threadId, visitedAt }]);
    assert.equal(invalidated, 1);
    assert.equal(refreshedCatalog, 1);
    assert.equal(notifiedDetail, 1);
  } finally {
    ws.close();
    await new Promise((resolve) => server.close(resolve));
    rpc.close();
  }
});

test("a reconnect after a bridge restart skips identical content and replaces changed content", async t => {
  const fs = require("node:fs/promises");
  const { join } = require("node:path");
  const { createRpcSocket } = await import("../bridge/native-host/rpc.mjs");
  const { createDetailFingerprints } = await import("../bridge/native-host/detail-fingerprints.mjs");
  const state = await fs.mkdtemp(join(require("node:os").tmpdir(), "ml-sync-"));
  t.after(() => fs.rm(state, { recursive: true, force: true }));
  const threadId = "33333333-3333-4333-8333-333333333333";
  const compactSnapshot = snapshot => snapshot;
  const projection = {thread: {id:threadId, title:"unchanged"}, turnItems:[],visibleTurnItems:[]};
  const previous = createDetailFingerprints({compactSnapshot,state});
  previous.rememberDetail(31,previous.detailHash({snapshotSequence:31,projection}));
  await previous.flushFingerprints();
  const restored = createDetailFingerprints({compactSnapshot,state});
  let sequence=31;
  const detailWatchers=new Map();
  const rpc=createRpcSocket({
    ...restored,compactSnapshot,detailWatchers,takeTicket:()=>true,
    catalogWatchers:new Set(),requestSources:new Map(),refreshRequestWatchers:()=>{},
    bridgeFor:()=>null,openDesktop:()=>({call:async()=>({data:[]}),close(){}}),
    catalog:{since:()=>null},detail:async()=>({snapshotSequence:++sequence,projection}),
  });
  const server = createServer();
  server.on("upgrade", rpc.upgrade);
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  try {
    for (const changed of [false,true]) {
      if (changed) projection.thread.title="changed";
      const ws=new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?wsTicket=test`);
      const chunks=[];
      ws.on("message",raw=>{const data=JSON.parse(raw); if(data._tag==="Chunk") chunks.push(...data.values);});
      try {
        await new Promise((resolve,reject)=>{ws.once("open",resolve);ws.once("error",reject);});
        ws.send(JSON.stringify({_tag:"Request",id:"sub",tag:"orchestration.subscribeThread",
          payload:{threadId,afterSequence:31,requestCompletionMarker:true,acceptCompactTurnItems:true}}));
        await waitFor(()=>chunks.some(item=>item.kind==="synchronized"));
        assert.deepEqual(chunks.map(item=>item.kind),changed?["snapshot","synchronized"]:["synchronized"]);
        if (changed) assert.equal(chunks[0].projection.thread.title,"changed");
      } finally {ws.close();}
      await waitFor(()=>!detailWatchers.has(threadId));
    }
  } finally {
    rpc.close();
    await new Promise(resolve=>server.close(resolve));
    await restored.flushFingerprints();
  }
});

test("overlapping subscriptions each project one approval", async () => {
const {createRpcSocket}=await import('../bridge/native-host/rpc.mjs');
const {createThreadViews}=await import('../bridge/native-host/views.mjs');
const {createDetailFingerprints}=await import('../bridge/native-host/detail-fingerprints.mjs');
const threadId='mock-thread';
let reads=0;
const views=createThreadViews({isBridgeThread:()=>true,bridgeFor:()=>({detail:async()=>{
  reads++;
  await new Promise(r=>setTimeout(r,80));
  return {snapshotSequence:1,projection:{thread:{id:threadId},runtimeRequests:[],turnItems:[],visibleTurnItems:[]}};
}})});
const rpc=createRpcSocket({...views,...createDetailFingerprints(views),takeTicket:()=>true,detailWatchers:new Map(),catalogWatchers:new Set(),requestSources:new Map(),refreshRequestWatchers:()=>{},bridgeFor:()=>null,openDesktop:observe=>{
 observe({method:'item/commandExecution/requestApproval',id:3,params:{threadId,command:'test'}});
 return {call:async()=>({data:[]}),close(){}};
}});
const server=createServer();
server.on('upgrade',rpc.upgrade);
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/ws?wsTicket=test');
const observed=[];
ws.on('message',raw=>{for(const item of JSON.parse(raw).values??[])if(item.kind==='snapshot')observed.push(item.projection.runtimeRequests.map(q=>q.id))});
try{
 await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)});
 for(const id of ['one','two'])ws.send(JSON.stringify({_tag:'Request',id,tag:'orchestration.subscribeThread',payload:{threadId,requestCompletionMarker:true}}));
 await waitFor(()=>observed.length===2);
 assert.equal(reads,1); assert.deepEqual(observed,[['3'],['3']]);
}finally{ws.close();rpc.close();await new Promise(r=>server.close(r))}
});

test("tool detail remains reachable beyond fifty pages", async()=>{
const threadId='mock-thread';
let reads=0;
const {createRpcSocket}=await import('../bridge/native-host/rpc.mjs');
const rpc=createRpcSocket({
 takeTicket:()=>true,detailWatchers:new Map(),catalogWatchers:new Set(),requestSources:new Map(),
 refreshRequestWatchers:()=>{},bridgeFor:()=>null,openDesktop:()=>({close(){}}),
 detail:async(_,id,{cursor})=>{
   const page=Number(cursor ?? 1);
   reads++;
   return {historyCursor:page<51?String(page+1):null,projection:{turnItems:[{id:'item-'+page}]}};
 },
});
const server=createServer();
server.on('upgrade',rpc.upgrade);
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const ws=new WebSocket('ws://127.0.0.1:'+server.address().port+'/ws?wsTicket=test');

try {
  await new Promise((resolve,reject)=>{ws.once('open',resolve);ws.once('error',reject)});
  for(const page of [50,51]){
    reads=0;
    const id='item-'+page;
    const answer=new Promise(resolve=>ws.once('message',raw=>resolve(JSON.parse(raw).exit)));
    ws.send(JSON.stringify({_tag:'Request',id,tag:'orchestration.getTurnItem',payload:{threadId,itemId:id}}));
    const result=await answer;
    assert.equal(result.value.item.id,id); assert.equal(reads,page);
  }
}finally{ws.close();rpc.close();await new Promise(r=>server.close(r))}
});

function startDispatchServer({ desktop, withCodexModelSettings = async (_client, command) => command, uploads } = {}) {
  return import("../bridge/native-host/rpc.mjs").then(async ({ createRpcSocket }) => {
    const rpc = createRpcSocket({
      takeTicket: () => true, detailWatchers: new Map(), catalogWatchers: new Set(), requestSources: new Map(),
      refreshRequestWatchers: () => {}, refreshCatalogWatchers: () => {}, bridgeFor: () => null,
      isBridgeThread: () => false, openDesktop: () => desktop,
      withCodexModelSettings, uploads,
      catalog: { since: () => null, invalidate() {} },
    });
    const server = createServer();
    server.on("upgrade", rpc.upgrade);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?wsTicket=ticket`);
    const messages = [];
    ws.on("message", (raw) => messages.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
    return {
      async exchange(payload, id) {
        ws.send(JSON.stringify({ _tag: "Request", id, tag: "orchestration.dispatchCommand", payload }));
        await waitFor(() => messages.some((m) => m._tag === "Exit" && m.requestId === id));
        return messages.find((m) => m._tag === "Exit" && m.requestId === id).exit;
      },
      async close() {
        ws.close();
        rpc.close();
        await new Promise((resolve) => server.close(resolve));
      },
    };
  });
}

test("a repeated message dispatch commandId replays its accepted result", async () => {
  const threadId = "44444444-4444-4444-8444-444444444444";
  const messageId = "55555555-5555-4555-8555-555555555555";
  const calls = [];
  const desktop = {
    async call(method, params) {
      calls.push([method, params]);
      if (method === "thread/turns/list") return { data: [] };
      if (method === "thread/resume" || method === "turn/start") return {};
      throw Error("unexpected desktop call: " + method);
    },
    close() {},
  };
  const harness = await startDispatchServer({ desktop });
  try {
    const command = {
      type: "message.dispatch", commandId: "command-1", messageId, threadId, text: "hello",
      dispatchMode: { type: "start_immediately" },
    };
    const first = await harness.exchange(command, "send-1");
    const second = await harness.exchange(command, "send-2");
    assert.equal(first._tag, "Success");
    assert.equal(second._tag, "Success");
    assert.deepEqual(first.value, second.value);
    assert.equal(calls.filter(([method]) => method === "turn/start").length, 1);
  } finally {
    await harness.close();
  }
});

test("a definitively unsent dispatch command can be retried with the same commandId", async () => {
  const threadId = "46464646-4646-4646-8464-646464646464";
  const messageId = "57575757-5757-4575-8575-575757575757";
  let attempts = 0;
  const desktop = {
    async call(method) {
      if (method === "thread/turns/list") return { data: [] };
      if (method === "thread/resume") return {};
      if (method === "turn/start") {
        attempts += 1;
        if (attempts === 1) throw Object.assign(Error("desktop unavailable"), { deliveryUnsent: true });
        return {};
      }
      throw Error("unexpected desktop call: " + method);
    },
    close() {},
  };
  const harness = await startDispatchServer({ desktop });
  try {
    const command = {
      type: "message.dispatch", commandId: "command-retry", messageId, threadId, text: "hello",
      dispatchMode: { type: "start_immediately" },
    };
    const failed = await harness.exchange(command, "send-1");
    const retried = await harness.exchange(command, "send-2");
    assert.equal(failed._tag, "Failure");
    assert.equal(retried._tag, "Success");
    assert.equal(attempts, 2);
  } finally {
    await harness.close();
  }
});

test("a retry with a new commandId does not start a turn whose message already exists", async () => {
  const threadId = "48484848-4848-4848-8484-848484848484";
  const messageId = "59595959-5959-4959-8959-595959595959";
  const turns = [];
  const calls = [];
  const desktop = {
    async call(method, params) {
      calls.push(method);
      if (method === "thread/resume") return {};
      if (method === "thread/turns/list") return { data: turns.slice(-1) };
      if (method === "turn/start") {
        turns.push({
          id: "turn-1", status: "inProgress",
          items: [{ type: "userMessage", id: "item-1", clientId: params.clientUserMessageId }],
        });
        return {};
      }
      throw Error("unexpected desktop call: " + method);
    },
    close() {},
  };
  const harness = await startDispatchServer({ desktop });
  try {
    const command = {
      type: "message.dispatch", commandId: "command-a", messageId, threadId, text: "hello",
      dispatchMode: { type: "start_immediately" },
    };
    const first = await harness.exchange(command, "send-1");
    const second = await harness.exchange({ ...command, commandId: "command-b" }, "send-2");
    assert.equal(first._tag, "Success");
    assert.equal(second._tag, "Success");
    assert.equal(calls.filter((method) => method === "turn/start").length, 1);
  } finally {
    await harness.close();
  }
});

test("thread creation retries an unavailable model with the original request ID", async () => {
  const { Hono } = require("hono");
  const { installThreadRoutes } = await import("../bridge/native-host/thread-routes.mjs");
  const app = new Hono();
  const projectId = "a".repeat(64);
  let available = false;
  let desktopLeases = 0;
  let creations = 0;
  installThreadRoutes(app, {
    openDesktop() { desktopLeases++; return { close() {} }; },
    readCatalog: async () => ({ projects: [{ id: projectId, workspaceRoot: "/workspace" }] }),
    catalogWatchers: new Set(),
    claude: {
      providerInfo: async () => ({ models: available ? [{ slug: "test" }] : [] }),
      create: async () => { creations++; return "claude:thread"; },
      prompt: async () => {},
    },
  });
  const submit = (model = "test") => app.request("/api/mobilecodex/threads", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId, requestId: "11111111-1111-4111-8111-111111111111",
      engine: "claude", model, text: "hello",
    }),
  });

  assert.equal((await submit()).status, 400);
  available = true;
  assert.equal((await submit()).status, 200);
  assert.equal((await submit()).status, 200);
  assert.equal((await submit("different")).status, 409);
  assert.equal(creations, 1);
  assert.equal(desktopLeases, 0);
});

test("a failed provider catalog backs off until its revision changes", async t => {
  const { createCatalogSync } = await import("../bridge/native-host/catalog.mjs");
  let revision = 1;
  let attempts = 0;
  const sync = createCatalogSync({
    openDesktop: () => ({ close() {} }),
    requestSources: new Map(),
    readCatalogShell: async () => ({ projects: [], threads: [] }),
    configWatchers: new Set(),
    claude: {
      revision: () => revision,
      onCatalogChange: () => {},
      catalog: async () => {
        attempts++;
        if (revision === 1) throw Error("directory unavailable");
        return { projects: [], threads: [{ id: "claude:recovered", title: "Recovered" }] };
      },
    },
  });
  t.after(() => sync.close());

  await sync.readCatalog();
  await sync.readCatalog();
  assert.equal(attempts, 1);
  revision++;
  assert.equal((await sync.readCatalog()).threads[0]?.title, "Recovered");
  assert.equal(attempts, 2);
});
