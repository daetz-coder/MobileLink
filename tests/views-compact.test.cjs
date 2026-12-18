const { test } = require("node:test");
const assert = require("node:assert/strict");

function snapshot(threadId, status) {
  const item = { id: threadId + ":item:1", threadId, status, type: "assistant_message" };
  return {
    snapshotSequence: 1,
    projection: {
      thread: { id: threadId },
      turnItems: [item],
      visibleTurnItems: [{ position: 0, visibility: "local", sourceThreadId: threadId, sourceItemId: item.id, item }],
    },
  };
}

test("bridge threads keep their turn items in compacted snapshots", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    queue: {}, pins: null, claude: null, antigravity: null,
    bridgeFor: () => null,
    isBridgeThread: (id) => ["antigravity:", "claude:"].some((prefix) => id?.startsWith(prefix)),
    defaultModel: async () => "default",
  });
  for (const id of ["antigravity:203220a5-08ab-41e9-b3bf-cc202e3931c9", "claude:abc"]) {
    const input = snapshot(id, "completed");
    const output = views.compactSnapshot(input, true);
    assert.equal(output, input, id + " should not be compacted");
    assert.equal(views.compactSnapshot(input, false), input);
  }
});

test("desktop threads still drop locally visible turn items", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    queue: {}, pins: null, claude: null, antigravity: null,
    bridgeFor: () => null,
    isBridgeThread: () => false,
    defaultModel: async () => "default",
  });
  const output = views.compactSnapshot(snapshot("11111111-1111-4111-8111-111111111111"), true);
  assert.equal(output.turnItemsOmitLocalVisible, true);
  assert.deepEqual(output.projection.turnItems, []);
  assert.equal(output.projection.visibleTurnItems.length, 1);
});

test("snapshots are left alone when the client did not ask for compaction", async () => {
  const { createThreadViews } = await import("../bridge/native-host/views.mjs");
  const views = createThreadViews({
    openDesktop: () => ({ call: async () => ({ data: [] }), close() {} }),
    queue: {}, pins: null, claude: null, antigravity: null,
    bridgeFor: () => null,
    isBridgeThread: () => false,
    defaultModel: async () => "default",
  });
  const input = snapshot("11111111-1111-4111-8111-111111111111");
  assert.equal(views.compactSnapshot(input, false), input);
});

test("simultaneous identical reads share work without pinning stale results or crossing pages", async () => {
  const {createThreadViews}=await import("../bridge/native-host/views.mjs");
  let reads=0;
  const views=createThreadViews({isBridgeThread:()=>true,bridgeFor:()=>({detail:async()=>++reads})});
  const read=cursor=>views.detail(null,"thread",{bounded:true,cursor});
  assert.deepEqual(await Promise.all([read("A"),read("A"),read("B")]),[1,1,2]);
  assert.equal(await read("A"),3);
});

test("snapshot fingerprints survive restarts without saving message text",async t=>{
  const fs=require("node:fs/promises");
  const {join}=require("node:path");
  const state=await fs.mkdtemp(join(require("node:os").tmpdir(),"ml-resume-"));
  t.after(()=>fs.rm(state,{recursive:true,force:true}));
  const {createDetailFingerprints}=await import("../bridge/native-host/detail-fingerprints.mjs");
  const make=()=>createDetailFingerprints({compactSnapshot:x=>x,state});
  const first=make();
  const hash=first.detailHash({text:"private conversation"});
  first.rememberDetail(100,hash);
  await first.flushFingerprints();
  assert.equal(make().detailVersions.get(100),hash);
  const file=join(state,"detail-fingerprints-v1.json");
  assert.ok(!(await fs.readFile(file,"utf8")).includes("private conversation"));
  await fs.writeFile(file,"broken");
  assert.equal(make().detailVersions.size,0);
});

test("history page hints are scoped to the thread and never store item bodies",async()=>{
  const {createThreadViews}=await import("../bridge/native-host/views.mjs");
  const views=createThreadViews({isBridgeThread:()=>true,bridgeFor:()=>({detail:async()=>snapshot("one","completed")})});
  await views.detail(null,"one",{cursor:"older",bounded:true});
  assert.equal(views.pageForItem("one","one:item:1"),"older");
  assert.equal(views.pageForItem("two","one:item:1"),undefined);
});
