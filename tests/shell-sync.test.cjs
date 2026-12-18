const { test } = require("node:test");
const assert = require("node:assert/strict");

test("rebuilt but equal rows produce no catalog events", async (t) => {
  const { createShellSync } = await import("../bridge/shell-sync.mjs");
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let sequence = 10,
    rows = [{ id: "a", title: "same" }];
  const next = () => ++sequence;
  const catalog = createShellSync(
    async () => ({ snapshotSequence: next(), projects: [], threads: rows }),
    next,
  );
  const initial = await catalog.read();
  rows = [{ id: "a", title: "same" }];
  t.mock.timers.tick(400);
  await catalog.read();
  assert.deepEqual(catalog.since(initial.snapshotSequence), []);
});

test("catalog resumes after additions, edits and removals, or replaces an expired cursor", async (t) => {
  const { createShellSync } = await import("../bridge/shell-sync.mjs");
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let sequence = 10,
    reads = 0,
    rows = [{ id: "a", title: "first" }];
  const next = () => ++sequence;
  const catalog = createShellSync(
    async () => {
      reads++;
      return { snapshotSequence: next(), projects: [{ id: "p" }], threads: rows };
    },
    next,
    2,
  );
  const [initial, concurrent] = await Promise.all([catalog.read(), catalog.read()]);
  assert.equal(initial, concurrent);
  assert.equal(reads, 1);
  const cursor = initial.snapshotSequence;
  assert.deepEqual(catalog.since(cursor), []);
  rows = [{ id: "a", title: "changed" }, { id: "b" }];
  t.mock.timers.tick(400);
  const changed = await catalog.read();
  assert.deepEqual(
    catalog.since(cursor).map((e) => e.thread),
    rows,
  );
  rows = [rows[1]];
  t.mock.timers.tick(400);
  await catalog.read();
  assert.equal(catalog.since(cursor), null);
  assert.deepEqual(
    catalog.since(changed.snapshotSequence).map((e) => [e.kind, e.threadId]),
    [["thread.removed", "a"]],
  );
});

test("invalidate during an in-flight load prevents stale snapshot from caching", async (t) => {
  const { createShellSync } = await import("../bridge/shell-sync.mjs");
  t.mock.timers.enable({ apis: ["Date"], now: 1000 });
  let sequence = 10;
  let releaseFirst;
  let calls = 0;
  const next = () => ++sequence;
  const catalog = createShellSync(async () => {
    calls++;
    if (calls === 1) {
      await new Promise((resolve) => { releaseFirst = resolve; });
      return { snapshotSequence: next(), projects: [], threads: [{ id: "a", title: "stale" }] };
    }
    return { snapshotSequence: next(), projects: [], threads: [{ id: "a", title: "fresh" }] };
  }, next);

  const firstRead = catalog.read();
  catalog.invalidate();
  releaseFirst();
  await firstRead;

  // Next read within 350ms TTL must NOT serve the invalidated stale snapshot
  const secondRead = await catalog.read();
  assert.equal(calls, 2);
  assert.equal(secondRead.threads[0].title, "fresh");
});

test("a late invalidated read cannot replace a newer catalog or publish reverse deltas", async () => {
  const { createShellSync } = await import("../bridge/shell-sync.mjs");
  let seq=0;
  const old = Promise.withResolvers();
  let first=true;
  const fresh={snapshotSequence:2,projects:[],threads:[{id:"a",title:"new"}]};
  const catalog=createShellSync(async()=>{if(first){first=false;return old.promise;}return fresh;},()=>++seq);
  const read=catalog.read();
  catalog.invalidate();
  const latest=await catalog.read();
  old.resolve({snapshotSequence:1,projects:[],threads:[]});
  assert.deepEqual(await read, latest);
  assert.deepEqual(catalog.since(latest.snapshotSequence),[]);
});

test("cold catalog starts all providers together and coalesces concurrent reads",async t=>{
  const {createCatalogSync}=await import("../bridge/native-host/catalog.mjs");
  const gate=Promise.withResolvers();
  const started=[];
  const source=id=>({revision:()=>1,onCatalogChange(){},async catalog(){
    started.push(id);await gate.promise;
    return {threads:[{id,updatedAt:"2026-12-01"}],projects:[]};
  }});
  const sync=createCatalogSync({openDesktop:()=>({close(){}}),requestSources:new Map(),
    readCatalogShell:source("codex").catalog,claude:source("claude"),antigravity:source("ag"),gemini:source("gemini")});
  t.after(()=>sync.close());
  const first=sync.readCatalog(),second=sync.readCatalog();
  assert.deepEqual(started.sort(),["ag","claude","codex","gemini"]);
  gate.resolve();
  assert.equal((await first).threads.length,4);
  assert.equal(await second,await first);
});
