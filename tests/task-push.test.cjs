const { it } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

it('pushes agent requests and failures without a phone socket, and only sends followed completions once', async () => {
  const [{ Hono }, { installTaskPush }] = await Promise.all([import('hono'), import('../bridge/task-push.mjs')])
  const state = await mkdtemp(join(tmpdir(), 'mobilelink-push-'))
  const app = new Hono()
  const delivered = []
  const watched = []
  let threads = []
  let resolveDelivery
  const firstDelivery = new Promise((resolve) => { resolveDelivery = resolve })
  const service = installTaskPush(app, {
    state, environmentId: 'mac', accessToken: 'test', watchRequests: (enabled) => watched.push(enabled),
    readCatalog: async () => ({ threads }),
    fetchPush: async (_, { body }) => {
      const batch = JSON.parse(body)
      delivered.push(...batch)
      resolveDelivery()
      return Response.json({ data: batch.map(() => ({ status: 'ok' })) })
    },
  })
  const request = (data) => app.request('/api/mobilecodex/task-push', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'ExpoPushToken[valid_test_token]', ...data }),
  })
  try {
    const registration = await request({
      threadId: 'watched', follow: true, zh: true, completionChannel: 'task-completions',
    })
    assert.equal(registration.status, 200)
    const now = new Date().toISOString()
    threads = [
      { id: 'watched', status: 'completed', latestRunId: '1', latestRunCompletedAt: now },
      { id: 'unwatched', status: 'completed', latestRunId: '1', latestRunCompletedAt: now },
      { id: 'error', status: 'failed', latestRunId: '2', latestRunCompletedAt: now },
      { id: 'input', pendingRuntimeRequest: { id: '3', kind: 'user_input', createdAt: now } },
      { id: 'approval', pendingRuntimeRequest: { id: '4', kind: 'command', createdAt: now } },
    ]
    await service.tick()
    await firstDelivery
    assert.ok(watched.includes(true))
    await service.tick()
    assert.deepEqual(delivered.map((entry) => [entry.data.threadId, entry.title]), [
      ['watched', '关注的任务已完成'],
      ['error', '任务失败'],
      ['input', '需要你回答'],
      ['approval', '需要审批'],
    ])
    assert.ok(delivered.every((entry) => entry.body === undefined && entry.data.environmentId === 'mac'))
    assert.deepEqual(delivered.map((entry) => entry.channelId), [
      'task-completions', 'agent-alerts', 'agent-alerts', 'agent-alerts',
    ])
    // A client downgrade must keep the follow and use the channel the client knows.
    assert.equal((await request({})).status, 200)
    threads = [{ ...threads[0], latestRunId: 'next' }]
    await service.tick()
    assert.equal(delivered.length, 5)
    assert.equal(delivered[4].channelId, 'agent-alerts')
  } finally {
    service.close()
    await rm(state, { recursive: true, force: true })
  }
})

it('keeps result details scoped to the latest recorded run', async () => {
  const { threadResult } = await import('../bridge/thread-result.mjs')
  const projection = {
    thread: { latestRunId: 'current' },
    runs: [{ id: 'current', status: 'completed', completedAt: '2026-12-03T06:00:00Z' }],
    messages: [
      { runId: 'old', role: 'assistant', text: 'old result' },
      { runId: 'current', role: 'assistant', text: '[Preview](https://example.com/demo)' },
    ],
    turnItems: [
      { runId: 'old', type: 'command_execution', input: 'node --test', exitCode: 1 },
      { runId: 'current', type: 'command_execution', input: 'npm test', exitCode: 0 },
      { runId: 'current', type: 'command_execution', input: 'git status', exitCode: 0 },
      { runId: 'current', type: 'file_change', changes: [{ path: 'level.gd' }, { path: 'level.gd' }] },
    ],
  }
  assert.deepEqual(threadResult({ projection }, '/project', 'main'), {
    workspace: '/project', branch: 'main', status: 'completed', completedAt: '2026-12-03T06:00:00Z',
    summary: '[Preview](https://example.com/demo)', files: ['level.gd'], tests: [{ command: 'npm test', exitCode: 0 }],
  })
})

it('ignores a null task-push state file instead of failing the tick', async () => {
  const [{ Hono }, { installTaskPush }, { writeFile }] = await Promise.all([
    import('hono'), import('../bridge/task-push.mjs'), import('node:fs/promises'),
  ])
  const state = await mkdtemp(join(tmpdir(), 'mobilelink-push-null-'))
  try {
    await writeFile(join(state, 'task-push.json'), 'null')
    const service = installTaskPush(new Hono(), {
      state, environmentId: 'mac', accessToken: 'test',
      watchRequests: () => {},
      readCatalog: async () => ({ threads: [] }),
    })
    await service.tick()
    service.close()
  } finally {
    await rm(state, { recursive: true, force: true })
  }
})

it('stops watching desktop requests immediately when the last push device is removed', async () => {
  const [{ Hono }, { installTaskPush }] = await Promise.all([import('hono'), import('../bridge/task-push.mjs')])
  const state = await mkdtemp(join(tmpdir(), 'mobilelink-push-remove-'))
  const app = new Hono()
  const watched = []
  const service = installTaskPush(app, {
    state, environmentId: 'mac', accessToken: 'test',
    watchRequests: (enabled) => watched.push(enabled),
    readCatalog: async () => ({ threads: [] }),
  })
  const post = (body) => app.request('/api/mobilecodex/task-push', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'ExpoPushToken[valid_remove_token]', ...body }),
  })
  try {
    assert.equal((await post({ threadId: 't1', follow: true })).status, 200)
    await service.tick()
    assert.equal(watched.at(-1), true)
    watched.length = 0
    assert.equal((await post({ remove: true })).status, 200)
    assert.deepEqual(watched, [false])
  } finally {
    service.close()
    await rm(state, { recursive: true, force: true })
  }
})

it("routes child approvals to their parent once and stops after device removal", async t => {
  const { Hono } = await import("hono");
  const { installTaskPush } = await import("../bridge/task-push.mjs");
  const state = await mkdtemp(join(tmpdir(), "mobilelink-approval-"));
  const app = new Hono();
  const sent = [];
  const threads = [];
  const push = installTaskPush(app, {
    state, environmentId: "demo", accessToken: "fixture", watchRequests() {},
    pendingRequests: () => [{ threadId: "hidden", request: { id: "hidden-id", kind: "user_input", createdAt: new Date().toISOString() } }],
    readCatalog: async () => ({threads}),
    fetchPush: async (_, {body}) => {
      const batch = JSON.parse(body);
      sent.push(...batch);
      return Response.json({data: batch.map(() => ({status:"ok"}))});
    },
  });
  t.after(async () => { push.close(); await rm(state, {recursive:true,force:true}); });
  const register = remove => app.request("/api/mobilecodex/task-push", {
    method:"POST", headers:{"Content-Type":"application/json"},
    body:JSON.stringify({token:"ExpoPushToken[valid_test_token]",remove}),
  });
  await register(false);
  const pendingRuntimeRequest = {kind:"command",id:"a",createdAt:new Date().toISOString()};
  threads.push({id:"parent"}, {id:"child",lineage:{relationshipToParent:"subagent",parentThreadId:"parent"}, pendingRuntimeRequest});
  await push.tick();
  assert.deepEqual(sent.map(row => row.data.threadId), ["parent"]);
  threads[0].pendingRuntimeRequest = pendingRuntimeRequest;
  await push.tick();
  assert.equal(sent.length,1);
  threads[0].pendingBackgroundTasks = [{ kind: "subagent", childThreadId: "hidden" }];
  await push.tick();
  assert.equal(sent[1].data.threadId, "parent");
  assert.equal(sent[1].data.mobilelinkTaskKind, "input");
  await register(true);
  threads[0].pendingRuntimeRequest = {...pendingRuntimeRequest,id:"b"};
  await push.tick();
  assert.equal(sent.length,2);
});
