const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { setImmediate: tick } = require('node:timers/promises')

async function setup(t, run) {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'ml-gemini-'))
  const load = () => loadGeminiConversations(dir, { run })
  const engine = await load()
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }) })
  const id = await engine.create(dir, randomUUID())
  return { engine, dir, id, load }
}

test('Gemini projects snapshots, persists Markdown, reuses binding and deduplicates', async t => {
  const calls = []
  const { engine, id, load } = await setup(t, async (_, input, emit) => {
    calls.push(input)
    emit({ type: 'submitted' })
    emit({ type: 'binding', desktopId: 'sidebar.conversation.c_test' })
    emit({ type: 'snapshot', text: 'partial' })
    await tick()
    return { markdown: '**done**' }
  })
  const request = randomUUID()
  await engine.prompt(id, request, 'first')
  assert.match(JSON.stringify(await engine.detail(id)), /partial/)
  await tick()
  await engine.prompt(id, request, 'first')
  await engine.dispatch({ threadId: id, type: 'message.dispatch', messageId: randomUUID(), text: 'next' })
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].desktopId, 'sidebar.conversation.c_test')
  const reopened = await load()
  const { projection } = await reopened.detail(id)
  assert.equal(projection.runs.length, 2)
  assert.match(JSON.stringify(projection), /\*\*done\*\*/)
  assert.equal((await reopened.catalog()).threads[0].providerInstanceId, 'gemini')
  await reopened.dispatch({ type: 'thread.archive', threadId: id })
  assert.equal((await reopened.catalog(true)).threads.length, 1)
  reopened.close()
})

test('Gemini serializes distinct windows, ignores foreign stops and cancels the owner', async t => {
  const calls = []
  const { engine, dir, id } = await setup(t, async (_, input, emit, signal) => {
    calls.push(input.text)
    emit({ type: 'binding', desktopId: input.text })
    if (input.text === 'A') await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('stop'))))
    return { markdown: 'ok' }
  })
  const other = await engine.create(dir, randomUUID())
  await engine.prompt(id, randomUUID(), 'A')
  await engine.prompt(other, randomUUID(), 'B')
  await engine.dispatch({ type: 'thread.stop', threadId: other })
  assert.deepEqual(calls, ['A'])
  assert.equal((await engine.detail(other)).projection.thread.queuedMessageCount, 1)
  await engine.dispatch({ type: 'run.interrupt', threadId: id })
  await tick()
  assert.deepEqual(calls, ['A', 'B'])
  assert.equal((await engine.detail(id)).projection.thread.status, 'interrupted')
  assert.equal((await engine.detail(other)).projection.thread.status, 'completed')
})

test('unconfirmed submission never auto-replays or starts a replacement chat', async t => {
  let calls = 0
  const { engine, id, load } = await setup(t, async (_, input, emit) => {
    calls++
    emit({ type: 'submitted' })
    throw Error('lost desktop')
  })
  const request = randomUUID()
  await engine.prompt(id, request, 'A')
  await tick()
  const next = await load()
  await next.prompt(id, request, 'A')
  await assert.rejects(async () => next.prompt(id, randomUUID(), 'B'), /未绑定/)
  assert.equal(calls, 1)
  next.close()
})

test('explicit import binds by identifier, reuses the thread and never sends', async t => {
  const desktopId = 'sidebar.conversation.c_a'
  const { engine, dir } = await setup(t, async (command, input) => {
    if (command === 'list') return { chats: [desktopId, 'sidebar.conversation.c_b'].map(id => ({ id, title: 'Same' })) }
    assert.equal(command, 'history')
    assert.equal(input.desktopId, desktopId)
    return { desktopId, turns: [{ text: 'prior question', answer: 'prior response' }] }
  })
  const imported = await engine.create(dir, randomUUID(), { desktopId })
  assert.equal(await engine.create(dir, randomUUID(), { desktopId }), imported)
  assert.match(JSON.stringify(await engine.detail(imported)), /prior response/)
  await assert.rejects(engine.create(dir, randomUUID(), { desktopId: 'missing' }))
})

test('native Gemini picker imports without sending and rejects changed request bindings', async t => {
  const { Hono } = await import('hono')
  const { installThreadRoutes } = await import('../bridge/native-host/thread-routes.mjs')
  const desktopId = 'sidebar.conversation.c_123'
  const { engine, dir } = await setup(t, async command => {
    if (command === 'list') return { chats: [{ id: desktopId, title: 'Gemini test' }], model: 'Desktop' }
    assert.equal(command, 'history')
    return { desktopId, turns: Array.from({ length: 15 }, (_, i) => ({ text: 'q' + i, answer: 'a' + i })) }
  })
  const app = new Hono()
  const projectId = 'a'.repeat(64)
  installThreadRoutes(app, {
    gemini: engine, openDesktop: () => ({ close() {} }),
    readCatalog: async () => ({ projects: [{ id: projectId, workspaceRoot: dir }] }),
  })
  const picker = await (await app.request('/api/mobilecodex/gemini/chats')).json()
  assert.equal(picker.model, 'Desktop')
  const requestId = randomUUID()
  const request = id => app.request('/api/mobilecodex/threads', {
    method: 'POST', body: JSON.stringify({ engine: 'gemini', requestId, projectId, desktopId: id, text: '' }),
  })
  const { threadId } = await (await request(desktopId)).json()
  assert.equal(threadId, 'gemini:' + requestId)
  assert.equal((await request('sidebar.conversation.c_other')).status, 409)
  assert.equal((await request(undefined)).status, 400)
  const first = await engine.detail(threadId, { bounded: true })
  assert.equal(first.projection.runs.length, 12)
  const older = await engine.detail(threadId, { bounded: true, cursor: first.historyCursor })
  assert.equal(older.projection.runs.length, 3)
})
