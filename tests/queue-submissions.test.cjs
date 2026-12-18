const assert = require("node:assert/strict");
const { mkdtemp, rm, stat, utimes, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");

test("queue submissions are written atomically and deduplicated in flight", async (t) => {
  const { createQueueSubmissions } = await import("../bridge/queue-submissions.cjs");
  const directory = await mkdtemp(join(tmpdir(), "mc-submissions-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const submissions = createQueueSubmissions({
    directory,
    client: { request: async () => { calls += 1; return { queuedSubmission: { id: "queued-1" } }; } },
    nativeItems: async () => [],
  });
  const input = [{ type: "text", text: "hello" }];
  const [first, second] = await Promise.all([
    submissions.add("thread-1", "message-1", input),
    submissions.add("thread-1", "message-1", input),
  ]);
  assert.deepEqual(first, { accepted: true, clientUserMessageId: "message-1", queuedSubmissionId: "queued-1" });
  assert.deepEqual(second, first);
  assert.equal(calls, 1);
  assert.equal((await stat(join(directory, "message-1.json"))).isFile(), true);
});

test("an unreadable receipt reports a submission conflict", async (t) => {
  const { createQueueSubmissions, SubmissionConflict } = await import("../bridge/queue-submissions.cjs");
  const directory = await mkdtemp(join(tmpdir(), "mc-submissions-bad-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, "message-bad.json"), "{");
  const submissions = createQueueSubmissions({
    directory,
    client: { request: async () => ({}) },
    nativeItems: async () => [],
  });
  await assert.rejects(
    () => submissions.add("thread-1", "message-bad", [{ type: "text", text: "hello" }]),
    SubmissionConflict,
  );
});

test("old receipts are pruned after the retention window", async (t) => {
  const { createQueueSubmissions } = await import("../bridge/queue-submissions.cjs");
  const directory = await mkdtemp(join(tmpdir(), "mc-submissions-prune-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "message-old.json");
  await writeFile(file, "{}");
  const old = new Date(Date.now() - 8 * 24 * 60 * 60_000);
  await utimes(file, old, old);
  const submissions = createQueueSubmissions({
    directory,
    client: { request: async () => ({}) },
    nativeItems: async () => [],
  });
  await submissions.prune();
  await assert.rejects(() => stat(file), { code: "ENOENT" });
});

test("a request that never left the bridge can be resubmitted under the same ID", async (t) => {
  const { createQueueSubmissions } = await import("../bridge/queue-submissions.cjs");
  const directory = await mkdtemp(join(tmpdir(), "mc-submissions-unsent-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const submissions = createQueueSubmissions({
    directory,
    client: {
      request: async () => {
        calls += 1;
        if (calls === 1) throw Object.assign(Error("connect ENOENT"), { deliveryUnsent: true });
        return { queuedSubmission: { id: "queued-2" } };
      },
    },
    nativeItems: async () => [],
  });
  const input = [{ type: "text", text: "hello" }];
  await assert.rejects(() => submissions.add("thread-1", "message-2", input), /ENOENT/);
  assert.equal((await stat(join(directory, "message-2.json")).catch(() => null)), null);
  assert.deepEqual(await submissions.add("thread-1", "message-2", input), {
    accepted: true, clientUserMessageId: "message-2", queuedSubmissionId: "queued-2",
  });
  assert.equal(calls, 2);
});

test("an ambiguous transport failure keeps the receipt and blocks a silent re-add", async (t) => {
  const { createQueueSubmissions, SubmissionConflict } = await import("../bridge/queue-submissions.cjs");
  const directory = await mkdtemp(join(tmpdir(), "mc-submissions-ambiguous-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  let calls = 0;
  const submissions = createQueueSubmissions({
    directory,
    client: { request: async () => { calls += 1; throw Error("Mac disconnected"); } },
    nativeItems: async () => [],
  });
  const input = [{ type: "text", text: "hello" }];
  await assert.rejects(() => submissions.add("thread-1", "message-3", input), /Mac disconnected/);
  await assert.rejects(() => submissions.add("thread-1", "message-3", input), SubmissionConflict);
  assert.equal(calls, 1);
});

test("an offline retry after retention reconciles a pending receipt instead of sending twice", async t => {
  const {createQueueSubmissions} = require("../bridge/queue-submissions.cjs");
  const directory = await mkdtemp(join(tmpdir(), "ml-retry-"));
  t.after(() => rm(directory, {recursive:true,force:true}));
  let calls=0;
  const queue=[];
  const submissions=createQueueSubmissions({
    directory, nativeItems:async()=>queue,
    client:{request:async()=>{calls++;throw Error("lost response");}},
  });
  await assert.rejects(submissions.add("t","id",[]), /lost response/);
  const old=new Date(Date.now()-8*86400000);
  await utimes(join(directory,"id.json"),old,old);
  await submissions.prune();
  queue.push({id:"queued",clientUserMessageId:"id"});
  assert.equal((await submissions.add("t","id",[])).queuedSubmissionId,"queued");
  assert.equal(calls,1);
});
