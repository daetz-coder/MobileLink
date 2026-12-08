const assert = require('node:assert/strict')
const { test } = require('node:test')

test('Harness shares the project and renders real prompts without runtime context', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const { threadShell } = await import('../bridge/t3-desktop.mjs')
  const cwd = '/project'
  const time = 1_800_000_000_000
  const codex = threadShell({ id: 'codex-id', cwd, createdAt: time / 1000, updatedAt: time / 1000 })
  function entry(seq, type, data, surfaceOp) {
    return { type: 'event', event: { seq, time: time + seq, type, data, surfaceOp } }
  }
  const bridge = harnessConversations({
    list: async () => [
      { sessionId: 'session-1', cwd, updatedAt: time, projections: { values: {
        title: 'Harness chat', subagentCatalog: [
          { id: 'child', name: 'Reviewer', createdAt: time + 12 },
          { id: 'active-child', name: 'Tester', createdAt: time + 13 },
        ],
      } } },
      { sessionId: 'child', cwd, updatedAt: time + 14, origin: 'subagent', parentSessionId: 'session-1',
        projections: { values: { mobilePushLifecycle: { lastTurnEnd: { reason: 'completed' } } } } },
      { sessionId: 'active-child', cwd, updatedAt: time + 14, origin: 'subagent', parentSessionId: 'session-1', running: true },
    ],
    create: () => assert.fail('replaying a known session must not create another'),
    events: async request => {
      assert.equal(request.address.sessionId, 'session-1')
      if (request.beforeSeq != null) {
        assert.equal(request.beforeSeq, 11)
        assert.equal(request.throughSeq, 15)
        return { cursor: 15, hasMore: false, records: [] }
      }
      return {
        cursor: 15, hasMore: true,
        records: [
          entry(11, 'turn/start', { turn: 2 }),
          entry(12, 'user/message', { source: { kind: 'user', rpcId: 'prompt-id' }, content: [{ type: 'text', text: '你好' }] }, 'append'),
          entry(13, 'user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'internal' }] }, 'append'),
          entry(14, 'assistant/message', { turn: 2, message: { content: [{ type: 'text', text: '你好！' }] } }, 'append'),
          entry(15, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
        ],
      }
    },
  })
  const shell = await bridge.merge({ threads: [codex], projects: [{ id: codex.projectId }] })
  assert.deepEqual(shell.threads.map(t => t.providerInstanceId), ['codex', 'dsh'])
  assert.equal(shell.threads[1].projectId, codex.projectId)
  assert.equal(shell.threads[1].activeSubagentCount, 1)
  assert.equal(shell.projects.length, 1)
  assert.equal(await bridge.create(cwd, '1'), 'dsh:session-1')
  await assert.rejects(() => bridge.create('/elsewhere', '1'), /different project/)
  const snapshot = await bridge.detail('dsh:session-1', { bounded: true })
  assert.deepEqual(snapshot.projection.messages.map(m => [m.role, m.text]), [
    ['user', '你好'], ['assistant', '你好！'],
  ])
  assert.equal(snapshot.projection.messages[0].id, 'prompt-id')
  assert.equal(snapshot.projection.runs[0].providerInstanceId, 'dsh')
  assert.deepEqual(snapshot.projection.subagents.map(({ title, status }) => [title, status]), [
    ['Reviewer', 'completed'], ['Tester', 'running'],
  ])
  assert.equal(snapshot.historyCursor, '15:11')
  assert.equal((await bridge.detail('dsh:session-1', { cursor: snapshot.historyCursor })).historyCursor, null)
})

test('Harness shell and transcript project real run state, durations and waiting', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const time = 1_800_000_000_000
  const scenarios = [
    { id: 'done', reason: 'completed', expected: 'completed', projected: true },
    { id: 'failed', reason: 'blocked', expected: 'failed' },
    { id: 'stopped', reason: 'aborted', expected: 'interrupted' },
    { id: 'running', expected: 'running' },
    { id: 'waiting', expected: 'running', waiting: true },
  ]
  const reads = new Map()
  const bridge = harnessConversations({
    list: async () => scenarios.map(({ id, reason, projected }) => ({
      sessionId: id, cwd: '/project', updatedAt: time + 500, running: !reason,
      projections: projected ? { values: { mobilePushLifecycle: { lastTurnEnd: { turn: 1, reason } } } } : undefined,
    })),
    events: async ({ address: { sessionId } }) => {
      reads.set(sessionId, (reads.get(sessionId) ?? 0) + 1)
      const { reason } = scenarios.find(row => row.id === sessionId)
      const records = [{ event: { type: 'turn/start', data: { turn: 1 }, seq: 1, time } }]
      if (reason) records.push({ event: { type: 'turn/end', data: { turn: 1, reason: { kind: reason } }, seq: 2, time: time + 500 } })
      return { records, cursor: records.length, hasMore: false }
    },
    state: async ({ sessionId }) => ({ pendingInput: sessionId === 'waiting' ? ['approval'] : [] }),
  })
  const input = { threads: [], projects: [] }
  const { threads } = await bridge.merge(Promise.resolve(input))
  const readCount = new Map(reads)
  await bridge.merge(input)
  for (const { id, reason, expected, waiting = false } of scenarios) {
    const shell = threads.find(thread => thread.id === 'dsh:' + id)
    assert.equal(shell.status, expected)
    assert.equal(shell.latestRunId, 'dsh:' + id + ':turn:1')
    assert.equal(shell.activeRunId, reason ? null : shell.latestRunId)
    assert.equal(shell.latestRunStartedAt, new Date(time).toISOString())
    assert.equal(shell.latestRunCompletedAt, reason ? new Date(time + 500).toISOString() : null)
    assert.equal(Boolean(shell.blockedOnThreadWait), waiting)
    assert.equal(reads.get(id), readCount.get(id) + (reason ? 0 : 1))
    const { projection } = await bridge.detail(shell.id, { bounded: true })
    assert.equal(projection.thread.status, expected)
    assert.equal(projection.runs[0].status, expected)
  }
})

test('Harness catalog and detail show the same per-conversation pending messages', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const message = id => ({
    id, source: { kind: 'user', rpcId: 'request-' + id },
    content: [{ type: 'text', text: id }],
  })
  const bridge = harnessConversations({
    list: async () => [
      { sessionId: 'running', running: true, projections: { values: { inbox: {
        'next-turn': [message('first'), message('second')],
      } } } },
      { sessionId: 'pending', blank: true, projections: { values: { inbox: {
        'next-step': [message('third')],
      } } } },
      { sessionId: 'empty' },
    ].map(row => ({ ...row, cwd: '/project', updatedAt: 1_800_000_000_000 })),
    events: async () => ({ records: [], cursor: 0, hasMore: false }),
    state: async () => ({ pendingInput: [] }),
  })
  const { threads } = await bridge.merge({ threads: [], projects: [] })
  assert.deepEqual(threads.map(thread => [thread.id, thread.queuedMessageCount]), [
    ['dsh:running', 2], ['dsh:pending', 1], ['dsh:empty', 0],
  ])
  for (const thread of threads) {
    const { projection } = await bridge.detail(thread.id, { bounded: true })
    assert.equal(projection.runs.filter(run => run.status === 'queued').length, thread.queuedMessageCount)
  }
})

test('Harness requests delegate on unrelated threads and can only be answered once in their own thread', async () => {
  const { harnessInteractions } = await import('../bridge/harness-interactions.mjs')
  const sent = []
  let receive
  const bridge = harnessInteractions({
    followInteractions(onFrame, onClose) { receive = onFrame; return onClose },
    async answerInteraction(message) { sent.push(message) },
  })
  const unwatch = bridge.watch('dsh:test', () => {})
  receive({ type: 'ready', clientId: 'peer' })
  receive({ type: 'waterfall', agentId: 'another', eventId: 'delegate',
    event: 'approval/request', request: { toolName: 'test operation' } })
  assert.deepEqual(sent[0].outcome, { kind: 'next' })
  receive({ type: 'waterfall', agentId: 'test', eventId: 'decision',
    event: 'approval/request', request: { toolName: 'test operation' } })
  assert.equal(bridge.summary('dsh:test').kind, 'permission')
  await assert.rejects(() => bridge.respond({ threadId: 'dsh:another', requestId: 'dsh:decision',
    decision: 'accept' }), /closed/)
  await assert.rejects(() => bridge.respond({ threadId: 'dsh:test', requestId: 'dsh:decision',
    decision: 'acceptForSession' }), /allow once/)
  await bridge.respond({ threadId: 'dsh:test', requestId: 'dsh:decision', decision: 'decline' })
  assert.deepEqual(sent[1], { clientId: 'peer', eventId: 'decision', outcome: { kind: 'result', value: 'rejected' } })
  assert.equal(bridge.summary('dsh:test'), null)
  unwatch()
})

test('Harness tools retain one command card and expose structured file changes', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const time = 1_800_000_000_000
  const events = [
    ['turn/start', { turn: 1 }],
    ['tool/ptc-dispatch-start', { subCallId: 'shell-1', name: 'bash', arguments: { command: 'printf okay' } }],
    ['tool/ptc-dispatch', { subCallId: 'shell-1', name: 'bash', content: [{ type: 'text', text: 'okay' }], meta: { exitCode: 0 } }],
    ['tool/call', { turn: 1, callId: 'file-1', name: 'edit', arguments: '{}' }],
    ['tool/result', { turn: 1, message: { toolCallId: 'file-1', content: [], meta: {
      changes: [{ path: 'readme.md', operation: 'update', diff: '+new' }],
    } } }],
    ['turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'Fixture failure' } } }],
  ]
  const bridge = harnessConversations({
    list: async () => [{ sessionId: 'tools', cwd: '/project', updatedAt: time, running: false }],
    events: async () => ({ records: events.map(([type, data], seq) => ({
      event: { type, data, seq, time: time + seq },
    })), cursor: events.length, hasMore: false }),
  })
  const { projection } = await bridge.detail('dsh:tools', { bounded: true })
  assert.equal(projection.thread.lastError, 'Fixture failure')
  assert.equal(projection.thread.status, 'failed')
  assert.equal(projection.turnItems.length, 2)
  assert.deepEqual(projection.turnItems.map(x => [x.type, x.nativeItemRef.nativeId]), [
    ['command_execution', 'shell-1'], ['file_change', 'file-1'],
  ])
  assert.equal(projection.turnItems[0].output, 'okay')
  assert.equal(projection.turnItems[1].diffStr, '+new')
})

test('a paired Harness stays visible across an offline start and later outage', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  let online = false
  const bridge = harnessConversations({ modelCatalog: async () => {
    if (!online) throw Error('offline')
    return { default: { provider: 'test', model: 'demo' }, groups: [
      { id: 'test', name: 'Test', models: [{ id: 'demo', name: 'Demo' }] },
    ] }
  } })
  const offline = await bridge.providerInfo()
  assert.equal(offline.instanceId, 'dsh')
  assert.equal(offline.status, 'error')
  online = true
  const ready = await bridge.providerInfo(true)
  assert.equal(ready.status, 'ready')
  assert.equal(ready.models.length, 1)
  online = false
  const stale = await bridge.providerInfo(true)
  assert.equal(stale.status, 'error')
  assert.deepEqual(stale.models, ready.models)
})

test('Harness replace frames remove tool cards from the rewritten range', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const time = 1_800_000_000_000
  const entry = (seq, type, data, surfaceOp) => ({ type: 'event', event: { seq, time: time + seq, type, data, surfaceOp } })
  const bridge = harnessConversations({
    list: async () => [{ sessionId: 'replace-session', cwd: '/project', updatedAt: time }],
    events: async () => ({
      cursor: 14,
      hasMore: false,
      records: [
        entry(10, 'turn/start', { turn: 1 }),
        entry(11, 'tool/call', { turn: 1, callId: 'call-old', name: 'bash', arguments: { command: 'echo old' } }, 'append'),
        entry(12, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'old' }] } }, 'append'),
        entry(13, 'assistant/message', {
          turn: 1, message: { content: [{ type: 'text', text: 'new' }] },
        }, { op: 'replace', startSeq: 11, endSeq: 12 }),
        entry(14, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
      ],
    }),
  })
  const detail = await bridge.detail('dsh:replace-session', { bounded: true })
  assert.equal(detail.projection.turnItems.some((item) =>
    item.type === 'harnessTool' || item.type === 'commandExecution'), false)
  assert.equal(detail.projection.messages.some((message) => message.text === 'new'), true)
})

test('Harness keeps archived sessions out of Recents when workspace state is unavailable', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const time = 1_800_000_000_000
  const bridge = harnessConversations({
    list: async () => [
      { sessionId: 'active-session', cwd: '/project', updatedAt: time },
      { sessionId: 'archived-session', cwd: '/project', updatedAt: time - 1 },
    ],
    followWorkspace: (onFrame, onClose) => {
      queueMicrotask(onClose)
      return () => {}
    },
  })
  const shell = await bridge.merge({ threads: [], projects: [] }, false)
  assert.deepEqual(shell.threads, [])
})

test('Harness ignores malformed session rows and event records', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const time = 1_800_000_000_000
  const entry = (seq, type, data) => ({ type: 'event', event: { seq, time: time + seq, type, data, surfaceOp: 'append' } })
  const bridge = harnessConversations({
    list: async () => [null, 42, { sessionId: 'guarded-session', cwd: '/project', updatedAt: time }],
    events: async () => ({
      cursor: 14,
      hasMore: false,
      records: [
        null,
        { type: 'event', event: { seq: 10, time: 'invalid', type: 'turn/start', data: { turn: 1 } } },
        entry(11, 'user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }),
        entry(12, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'hello' }] } }),
        { event: { seq: 13, time: 9e15, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } } },
        entry(14, 'turn/end'),
        {},
        { event: null },
      ],
    }),
  })
  const detail = await bridge.detail('dsh:guarded-session', { bounded: true })
  assert.equal(detail.projection.thread.latestRunStartedAt, null)
  assert.equal(detail.projection.thread.latestRunCompletedAt, null)
  assert.equal(detail.projection.thread.status, 'completed')
  assert.deepEqual(detail.projection.messages.map((message) => message.text), ['hi', 'hello'])
})

test('Harness keeps a history cursor when the first page record is malformed', async () => {
  const { harnessConversations } = await import('../bridge/harness-conversations.mjs')
  const time = 1_800_000_000_000
  const entry = (seq, type, data) => ({ type: 'event', event: { seq, time: time + seq, type, data, surfaceOp: 'append' } })
  const bridge = harnessConversations({
    list: async () => [{ sessionId: 'cursor-session', cwd: '/project', updatedAt: time }],
    events: async () => ({
      cursor: 40,
      hasMore: true,
      records: [
        null,
        {},
        entry(10, 'turn/start', { turn: 1 }),
        entry(11, 'assistant/message', { turn: 1, message: { content: [{ type: 'text', text: 'hi' }] } }),
        { event: null },
      ],
    }),
  })
  const detail = await bridge.detail('dsh:cursor-session', { bounded: true })
  assert.equal(detail.historyCursor, '40:10')
  assert.equal(detail.hasMoreHistory, true)
})
