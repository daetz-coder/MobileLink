const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough } = require('node:stream')

function fakeLaunch(scripted) {
  const calls = []
  const launch = (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.kill = () => {
      child.signalCode = 'SIGTERM'
      child.stdout.end()
      queueMicrotask(() => child.emit('close', null))
    }
    const handler = scripted[calls.length - 1]
    queueMicrotask(() => handler(child, args))
    return child
  }
  return { launch, calls }
}

test('antigravity bridge creates, streams, resumes, and manages queue', async () => {
  const { loadAntigravityConversations, isAntigravityThread } = await import('./antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-test-'))
  try {
    const state = join(root, 'state')
    const workspace = join(root, 'repo')
    const fakeBin = join(root, 'agy')
    mkdirSync(state, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)

    const missing = await loadAntigravityConversations(state, { configuredBinary: join(root, 'missing-agy') })
    assert.equal(missing, null)

    const { launch, calls } = fakeLaunch([
      (child) => {
        child.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'agy-conv-1' }) + '\n')
        child.stdout.write(JSON.stringify({ event: { delta: { type: 'text_delta', text: 'Hel' } } }) + '\n')
        child.stdout.write(JSON.stringify({
          type: 'assistant',
          uuid: 'a1',
          message: { content: [{ type: 'text', text: 'Hello from Antigravity' }] },
        }) + '\n')
        child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Hello from Antigravity' }) + '\n')
        child.stdout.end()
        queueMicrotask(() => child.emit('close', 0))
      },
      (child) => {
        child.stdout.write(JSON.stringify({
          type: 'assistant',
          uuid: 'a2',
          message: { content: [{ type: 'text', text: 'Follow-up reply' }] },
        }) + '\n')
        child.stdout.write(JSON.stringify({ type: 'result', is_error: false, result: 'Follow-up reply' }) + '\n')
        child.stdout.end()
        queueMicrotask(() => child.emit('close', 0))
      },
    ])

    const bridge = await loadAntigravityConversations(state, {
      home: join(root, 'agy-home'),
      configuredBinary: fakeBin,
      launch,
    })
    assert.ok(bridge)
    assert.equal(bridge.providerInfo().driver, 'antigravity')

    const req1 = '11111111-1111-4111-8111-111111111111'
    const threadId = await bridge.create(workspace, req1, {})
    assert.equal(isAntigravityThread(threadId), true)

    await bridge.prompt(threadId, req1, 'First message')
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.equal(calls.length, 1)
    assert.ok(calls[0].args.includes('-p'))
    assert.ok(calls[0].args.includes('First message'))
    assert.equal(calls[0].args.includes('--conversation'), false)

    const detail1 = await bridge.detail(threadId)
    assert.equal(detail1.projection.thread.status, 'completed')
    assert.equal(detail1.projection.runs.length, 1)

    const req2 = '22222222-2222-4222-8222-222222222222'
    await bridge.dispatch({
      type: 'message.dispatch',
      threadId,
      messageId: req2,
      text: 'Second message',
    })
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.equal(calls.length, 2)
    const convIdx = calls[1].args.indexOf('--conversation')
    assert.notEqual(convIdx, -1)
    assert.equal(calls[1].args[convIdx + 1], 'agy-conv-1')

    const cat = await bridge.catalog(false)
    assert.equal(cat.threads.length, 1)
    assert.equal(cat.threads[0].id, threadId)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
