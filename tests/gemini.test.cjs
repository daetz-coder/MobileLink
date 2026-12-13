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
