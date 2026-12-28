const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough } = require('node:stream')

function fakeLaunch(scripted) {
  const calls = []
  const launch = (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stdin = new PassThrough()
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

function fakeAcpLaunch(server, { exitCode = 0 } = {}) {
  const calls = []
  const launch = (binary, args, options) => {
    calls.push({ binary, args, cwd: options.cwd })
    const child = new EventEmitter()
    child.stdout = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = () => {
      child.signalCode = 'SIGTERM'
      child.stdout.end()
      queueMicrotask(() => child.emit('close', null))
    }
    let buffer = ''
    const kill = child.kill
    child.kill = () => {
      kill()
      if (exitCode !== null) child.emit('close', exitCode)
    }
    child.stdin.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (!line.trim()) continue
        queueMicrotask(() => server(child, JSON.parse(line)))
      }
    })
    return child
  }
  return { launch, calls }
}

test('antigravity bridge creates, streams, resumes, and manages queue', async () => {
  const { loadAntigravityConversations, isAntigravityThread } = await import('../bridge/antigravity-conversations.mjs')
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
    assert.equal((await bridge.providerInfo()).driver, 'antigravity')

    const req1 = '11111111-1111-4111-8111-111111111111'
    const threadId = await bridge.create(workspace, req1, {})
    assert.equal(isAntigravityThread(threadId), true)
    assert.equal((await bridge.detail(threadId)).projection.thread.runtimeMode, 'full-access')
    await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'approval-required' })
    assert.equal((await bridge.detail(threadId)).projection.thread.runtimeMode, 'approval-required')
    await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'full-access' })
    assert.equal((await bridge.detail(threadId)).projection.thread.runtimeMode, 'full-access')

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

test('antigravity supervised turns ask the phone before guarded tools', async () => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-acp-'))
  try {
    const state = join(root, 'state')
    const workspace = join(root, 'repo')
    const fakeBin = join(root, 'agy')
    mkdirSync(state, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)

    let approval = null
    const { launch, calls } = fakeAcpLaunch((child, message) => {
      if (message.id === 1) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\n')
      } else if (message.id === 2) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {
          sessionId: 'acp-conv-1', models: { currentModelId: 'gemini-4-neon-medium' },
        } }) + '\n')
      } else if (message.id === 3) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }) + '\n')
      } else if (message.id === 4) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: {
          sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', kind: 'execute',
          title: 'echo hi', args: { CommandLine: 'echo hi' }, status: 'pending',
        } } }) + '\n')
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: {
          toolCall: { toolCallId: 'call-1', name: 'run_command', kind: 'execute', title: 'echo hi', args: { CommandLine: 'echo hi' } },
          options: [{ optionId: 'approve-this-call', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
        } }) + '\n')
      } else if (message.id === 'perm-1') {
        approval = message.result
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: {
          sessionUpdate: 'tool_call_update', toolCallId: 'call-1', name: 'run_command', kind: 'execute',
          status: 'completed', rawOutput: { output: 'hi', exit_code: 0 },
        } } }) + '\n')
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' },
        } } }) + '\n')
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: {
          stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, thoughtTokens: 1, totalTokens: 13 },
        } }) + '\n')
      }
    })

    const bridge = await loadAntigravityConversations(state, {
      home: join(root, 'agy-home'),
      configuredBinary: fakeBin,
      launch,
    })
    const req = '33333333-3333-4333-8333-333333333333'
    const threadId = await bridge.create(workspace, req, {})
    await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'approval-required' })
    await bridge.prompt(threadId, req, 'run echo hi')

    let detail
    for (let attempt = 0; attempt < 100; attempt += 1) {
      detail = await bridge.detail(threadId)
      if (detail.projection.thread.pendingRuntimeRequest) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.ok(detail.projection.thread.pendingRuntimeRequest)
    assert.equal(detail.projection.turnItems.some((item) => item.type === 'approval_request'), true)

    await bridge.dispatch({
      type: 'runtime-request.respond',
      threadId,
      requestId: detail.projection.thread.pendingRuntimeRequest.id,
      decision: 'accept',
    })
    await new Promise((resolve) => setTimeout(resolve, 60))

    assert.deepEqual(approval, { outcome: { outcome: 'selected', optionId: 'approve-this-call' } })
    const settled = await bridge.detail(threadId)
    assert.equal(settled.projection.thread.pendingRuntimeRequest, null)
    assert.equal(settled.projection.thread.status, 'completed')
    assert.ok(calls[0].args.includes('acp'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an ACP turn that finished stays completed when the CLI exits by signal', async () => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-acp-signal-'))
  try {
    const state = join(root, 'state')
    const workspace = join(root, 'repo')
    const fakeBin = join(root, 'agy')
    mkdirSync(state, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)

    const { launch } = fakeAcpLaunch((child, message) => {
      if (message.id === 1) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\n')
      } else if (message.id === 2) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 'acp-conv-signal' } }) + '\n')
      } else if (message.id === 3) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }) + '\n')
      } else if (message.id === 4) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' },
        } } }) + '\n')
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }) + '\n')
      }
    }, { exitCode: null })

    const bridge = await loadAntigravityConversations(state, {
      home: join(root, 'agy-home'),
      configuredBinary: fakeBin,
      launch,
    })
    const req = '44444444-4444-4444-8444-444444444444'
    const threadId = await bridge.create(workspace, req, {})
    await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'auto-accept-edits' })
    await bridge.prompt(threadId, req, 'say done')

    let detail
    for (let attempt = 0; attempt < 100; attempt += 1) {
      detail = await bridge.detail(threadId)
      if (detail.projection.thread.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(detail.projection.thread.status, 'completed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('external ACP cancellation interrupts the turn and holds the next message', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-acp-cancel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fakeBin = join(root, 'agy')
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  mkdirSync(join(root, 'state'))
  let cancel
  const prompted = new Promise(resolve => {
    cancel = resolve
  })
  const { launch, calls } = fakeAcpLaunch((child, message) => {
    const reply = result => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) + '\n')
    if (message.id === 1) reply({ protocolVersion: 1 })
    if (message.id === 2) reply({ sessionId: 'acp-cancelled' })
    if (message.id === 3) reply({})
    if (message.id === 4) cancel(() => reply({ stopReason: 'cancelled' }))
  })
  const bridge = await loadAntigravityConversations(join(root, 'state'), {
    home: join(root, 'agy-home'), configuredBinary: fakeBin, launch,
  })
  const request = '44444444-4444-4444-8444-444444444441'
  const threadId = await bridge.create(root, request, {})
  await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'approval-required' })
  await bridge.prompt(threadId, request, 'first')
  const finish = await prompted
  await bridge.prompt(threadId, '44444444-4444-4444-8444-444444444442', 'queued')
  finish()

  let detail
  for (let attempt = 0; attempt < 100; attempt += 1) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status === 'interrupted') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(detail.projection.thread.status, 'interrupted')
  assert.equal(detail.projection.thread.queuedMessageCount, 1)
  assert.equal(calls.length, 1)
})

test('ACP deadlines fail stalled requests after initialize', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  for (const [stalledId, stage] of [[2, 'session/new'], [3, 'session/set_model'], [4, 'session/prompt']]) {
    await t.test(stage, async t => {
      const root = mkdtempSync(join(tmpdir(), 'mc-agy-acp-timeout-'))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const fakeBin = join(root, 'agy')
      writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      mkdirSync(join(root, 'state'))
      const { launch } = fakeAcpLaunch((child, message) => {
        if (message.id === stalledId) return
        const responses = {
          1: { protocolVersion: 1 },
          2: { sessionId: 'acp-timeout', models: { currentModelId: 'gemini-4-neon-medium' } },
          3: {},
        }
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: responses[message.id] }) + '\n')
      })
      const bridge = await loadAntigravityConversations(join(root, 'state'), {
        home: join(root, 'agy-home'), configuredBinary: fakeBin, launch,
        acpHandshakeTimeoutMs: 30, acpPromptIdleTimeoutMs: 30,
      })
      const request = '44444444-4444-4444-8444-444444444443'
      const threadId = await bridge.create(root, request, {})
      await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'approval-required' })
      await bridge.prompt(threadId, request, 'first')
      let detail
      for (let attempt = 0; attempt < 100; attempt += 1) {
        detail = await bridge.detail(threadId)
        if (detail.projection.thread.status === 'failed') break
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(detail.projection.thread.status, 'failed')
      assert.ok(JSON.stringify(detail.projection).includes(`timed out during ${stage}`))
    })
  }
})

test('a failed resume reports the turn instead of silently starting a new conversation', async () => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-resume-'))
  try {
    const state = join(root, 'state')
    const workspace = join(root, 'repo')
    const fakeBin = join(root, 'agy')
    mkdirSync(state, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)

    let sessions = 0
    let resumes = 0
    const { launch } = fakeAcpLaunch((child, message) => {
      if (message.id === 1) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\n')
      } else if (message.id === 2) {
        if (message.method === 'session/new') sessions += 1
        if (message.method === 'session/resume') {
          resumes += 1
          if (resumes >= 1) {
            child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, error: {
              code: -32000, message: 'conversation is busy',
            } }) + '\n')
            return
          }
        }
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: 'acp-conv-resume' } }) + '\n')
      } else if (message.id === 3) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, result: {} }) + '\n')
      } else if (message.id === 4) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }) + '\n')
      }
    })

    const bridge = await loadAntigravityConversations(state, {
      home: join(root, 'agy-home'),
      configuredBinary: fakeBin,
      launch,
    })
    const req = '55555555-5555-4555-8555-555555555555'
    const threadId = await bridge.create(workspace, req, {})
    await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'auto-accept-edits' })

    const settled = async (expectedRuns) => {
      let last
      for (let attempt = 0; attempt < 100; attempt += 1) {
        last = await bridge.detail(threadId)
        if ((last.projection.runs?.length ?? 0) >= expectedRuns && last.projection.thread.status !== 'running') return last
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      throw Error('turn did not settle: ' + JSON.stringify({
        status: last?.projection?.thread?.status,
        runs: last?.projection?.runs?.map((run) => run.status),
        items: last?.projection?.turnItems?.map((item) => [item.type, item.text]),
      }))
    }

    await bridge.prompt(threadId, req, 'first')
    assert.equal((await settled(1)).projection.thread.status, 'completed')
    await bridge.prompt(threadId, '66666666-6666-4666-8666-666666666666', 'second')
    const failed = await settled(2)
    assert.equal(sessions, 1)
    assert.equal(resumes, 1)
    assert.equal(failed.projection.thread.status, 'failed')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a thread interrupted by a crash still shows its last prompt', async () => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-crash-'))
  try {
    const state = join(root, 'state')
    const workspace = join(root, 'repo')
    const sessions = join(state, 'antigravity')
    mkdirSync(sessions, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    const fakeBin = join(root, 'agy')
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)
    const id = '77777777-7777-4777-8777-777777777777'
    const at = new Date().toISOString()
    writeFileSync(join(sessions, id + '.json'), JSON.stringify({
      cwd: workspace,
      createdAt: at,
      updatedAt: at,
      queue: [],
      turns: [],
      held: true,
      last: { id: '88888888-8888-4888-8888-888888888888', text: 'lost prompt', at, status: 'running' },
    }))

    const bridge = await loadAntigravityConversations(state, {
      home: join(root, 'agy-home'),
      configuredBinary: fakeBin,
      launch: () => {},
    })
    const detail = await bridge.detail('antigravity:' + id)
    assert.equal(detail.projection.thread.status, 'interrupted')
    assert.equal(detail.projection.turnItems.some((item) =>
      item.type === 'user_message' && item.text === 'lost prompt'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a rejected model selection fails the turn before prompting', async () => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-model-'))
  try {
    const state = join(root, 'state')
    const workspace = join(root, 'repo')
    const fakeBin = join(root, 'agy')
    mkdirSync(state, { recursive: true })
    mkdirSync(workspace, { recursive: true })
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(fakeBin, 0o755)

    let prompted = false
    const { launch } = fakeAcpLaunch((child, message) => {
      if (message.id === 1) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1 } }) + '\n')
      } else if (message.id === 2) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: {
          sessionId: 'acp-conv-model', models: { currentModelId: 'removed-model' },
        } }) + '\n')
      } else if (message.id === 3) {
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'unknown model' } }) + '\n')
      } else if (message.id === 4) {
        prompted = true
        child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }) + '\n')
      }
    })

    const bridge = await loadAntigravityConversations(state, {
      home: join(root, 'agy-home'),
      configuredBinary: fakeBin,
      launch,
    })
    const req = '99999999-9999-4999-8999-999999999999'
    const threadId = await bridge.create(workspace, req, {})
    await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'auto-accept-edits' })
    await bridge.prompt(threadId, req, 'hello')

    let detail
    for (let attempt = 0; attempt < 100; attempt += 1) {
      detail = await bridge.detail(threadId)
      if (detail.projection.thread.status !== 'running') break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.equal(detail.projection.thread.status, 'failed')
    assert.equal(prompted, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('empty Antigravity model discovery backs off and allows a manual refresh', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const { readFileSync } = require('node:fs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binary = join(root, 'agy')
  const calls = join(root, 'calls')
  writeFileSync(binary, `#!/bin/sh
echo launch >> "${calls}"
read -r request
echo '{"id":1,"result":{}}'
read -r request
echo '{"id":2,"result":{"models":{"availableModels":[]}}}'
`, { mode: 0o700 })

  const bridge = await loadAntigravityConversations(root, { configuredBinary: binary })
  const initial = await bridge.providerInfo()
  assert.ok(initial.models.length)
  assert.equal(readFileSync(calls, 'utf8'), 'launch\n')
  await bridge.providerInfo(true)
  await bridge.providerInfo()
  assert.equal(readFileSync(calls, 'utf8'), 'launch\nlaunch\n')
})

test('full-access resumes IDE conversations over ACP with --app-data-dir and auto-approves', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-ide-full-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '.gemini', 'antigravity')
  const convDir = join(home, 'conversations')
  const workspace = join(root, 'repo')
  const stateDir = join(root, 'state')
  const convId = 'babb8f7c-4252-4b6d-bf1f-2fae4d1906bc'
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(convDir, `${convId}.db`), 'stub')
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId, 'IDE Chat', 'hi', JSON.stringify([`file://${workspace}`]), 'idle',
    '2026-12-05T07:00:00.000Z', '2026-12-05T07:00:00.000Z', 'antigravity',
  )
  db.close()

  // An override written by an earlier turn must not hide the IDE summary row.
  const overridesDir = join(stateDir, 'antigravity')
  mkdirSync(overridesDir, { recursive: true })
  writeFileSync(join(overridesDir, `${convId}.json`), JSON.stringify({
    cwd: workspace,
    createdAt: '2026-12-05T07:00:00.000Z',
    updatedAt: '2026-12-05T07:00:00.000Z',
    queue: [],
  }))

  const binary = join(root, 'agy')
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const { launch, calls } = fakeAcpLaunch((child, msg) => {
    if (msg.id === 1) {
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n')
    } else if (msg.id === 2) {
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: convId } }) + '\n')
    } else if (msg.id === 4) {
      child.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: 99, method: 'session/request_permission',
        params: { toolCall: { kind: 'execute', title: 'Bash', rawInput: { command: 'echo hi' } } },
      }) + '\n')
    } else if (msg.id === 99) {
      assert.equal(msg.result?.outcome?.optionId, 'allow')
      child.stdout.write(JSON.stringify({
        jsonrpc: '2.0', method: 'session/update',
        params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } } },
      }) + '\n')
      child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }) + '\n')
    }
  })

  const bridge = await loadAntigravityConversations(stateDir, { home, configuredBinary: binary, launch })
  const threadId = `antigravity:${convId}`
  await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'full-access' })
  await bridge.prompt(threadId, '11111111-1111-4111-8111-111111111111', 'Run check')
  let detail
  for (let i = 0; i < 50; i += 1) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status !== 'running') break
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(detail.projection.thread.status, 'completed')
  assert.equal(calls.length, 1)
  assert.ok(calls[0].args.includes('acp'))
  assert.ok(calls[0].args.includes('--dangerously-skip-permissions'))
  const dirIdx = calls[0].args.indexOf('--app-data-dir')
  assert.equal(calls[0].args[dirIdx + 1], 'antigravity')
})

test('cached Antigravity models load immediately and background refresh notifies listeners', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
read -r req
echo '{"id":1,"result":{}}'
read -r req
echo '{"id":2,"result":{"models":{"currentModelId":"gemini-4-hydrogen-medium","availableModels":[{"modelId":"gemini-4-hydrogen-medium","name":"Gemini 4 Hydrogen (Medium)"},{"modelId":"gemini-4-hydrogen-high","name":"Gemini 4 Hydrogen (High)"}]}}}'
`, { mode: 0o700 })
  const cacheDir = join(root, 'antigravity')
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, 'models.json'), JSON.stringify({
    models: [{ slug: 'cached-model', name: 'Cached Model', isDefault: true, supportedRuntimeModes: ['full-access'], capabilities: null }],
    lookup: [['cached-model:', 'cached-model']],
  }))

  const bridge = await loadAntigravityConversations(root, { configuredBinary: binary })
  const initial = await bridge.providerInfo()
  assert.equal(initial.models[0].slug, 'cached-model')

  const updated = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for provider change')), 5000)
    const unsub = bridge.onProviderChange((info) => {
      clearTimeout(timer)
      unsub()
      resolve(info)
    })
  })
  assert.equal(updated.models[0].slug, 'gemini-4-hydrogen')
  const efforts = updated.models[0].capabilities.optionDescriptors[0].options.map(o => o.id)
  assert.deepEqual(efforts, ['medium', 'high'])
  const { threads } = await bridge.catalog()
  assert.equal(Array.isArray(threads), true)
})

test('computer Antigravity conversations inherit default model and default reasoning effort', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-default-model-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '.gemini', 'antigravity')
  const convDir = join(home, 'conversations')
  const workspace = join(root, 'repo')
  const stateDir = join(root, 'state')
  const convId = 'cabb8f7c-4252-4b6d-bf1f-2fae4d1906bc'
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(join(stateDir, 'antigravity'), { recursive: true })
  writeFileSync(join(convDir, `${convId}.db`), 'stub')
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId, 'Desktop Chat', 'hello', JSON.stringify([`file://${workspace}`]), 'idle',
    '2026-12-05T07:00:00.000Z', '2026-12-05T07:00:00.000Z', 'antigravity',
  )
  db.close()

  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
read -r req
echo '{"id":1,"result":{}}'
read -r req
echo '{"id":2,"result":{"models":{"currentModelId":"gemini-4-hydrogen-medium","availableModels":[{"modelId":"gemini-4-hydrogen-medium","name":"Gemini 4 Hydrogen (Medium)"},{"modelId":"gemini-4-hydrogen-high","name":"Gemini 4 Hydrogen (High)"}]}}}'
`, { mode: 0o700 })

  const bridge = await loadAntigravityConversations(stateDir, { home, configuredBinary: binary })
  const { threads } = await bridge.catalog()
  const thread = threads.find(entry => entry.id === `antigravity:${convId}`)
  assert.ok(thread)
  assert.equal(thread.modelSelection.model, 'gemini-4-hydrogen')
  assert.deepEqual(thread.modelSelection.options, [{ id: 'reasoningEffort', value: 'medium' }])
})

test('unchanged Antigravity history is served from disk without spawning agy', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-history-cache-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '.gemini', 'antigravity')
  const convDir = join(home, 'conversations')
  const workspace = join(root, 'repo')
  const stateDir = join(root, 'state')
  const cacheDir = join(stateDir, 'antigravity', 'history-cache')
  const convId = 'c0ffee00-0000-4000-8000-000000000001'
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(cacheDir, { recursive: true })
  const dbFile = join(convDir, `${convId}.db`)
  writeFileSync(dbFile, 'stub')
  const info = statSync(dbFile)
  const at = '2026-12-05T07:00:00.000Z'
  writeFileSync(join(cacheDir, `${convId}.json`), JSON.stringify({
    version: `db-v2:${info.ino}:${info.mtimeMs}:${info.size}:0:0`,
    turns: [{
      id: `antigravity:${convId}:run:cached`,
      startedAt: Date.parse(at) / 1000,
      completedAt: Date.parse(at) / 1000 + 1,
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'cached-user', content: [{ type: 'text', text: 'Cached question' }] },
        { type: 'agentMessage', id: 'cached-agent', text: 'Cached answer', streaming: false, at },
      ],
    }],
  }))
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId, 'Cached IDE Chat', 'hi', JSON.stringify([`file://${workspace}`]), 'idle',
    at, at, 'antigravity',
  )
  db.close()

  const launches = join(root, 'launches')
  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
echo "$@" >> "${launches}"
read -r request
echo '{"id":1,"result":{}}'
read -r request
echo '{"id":2,"result":{"models":{"availableModels":[]}}}'
`, { mode: 0o700 })

  const bridge = await loadAntigravityConversations(stateDir, { home, configuredBinary: binary })
  const before = readFileSync(launches, 'utf8')
  const detail = await bridge.detail(`antigravity:${convId}`, { bounded: true })
  const after = readFileSync(launches, 'utf8')
  assert.equal(after, before)
  assert.equal(detail.projection.runs.length, 1)
  assert.equal(detail.projection.turnItems.some(item => item.text === 'Cached answer'), true)
})

test('antigravity history replay runs on a disposable copy of the conversation state', async t => {
  const { createHistorySandbox } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-history-sandbox-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const gemini = join(root, '.gemini')
  const home = join(gemini, 'antigravity')
  const convDir = join(home, 'conversations')
  const convId = 'c0ffee00-0000-4000-8000-000000000003'
  mkdirSync(convDir, { recursive: true })
  writeFileSync(join(convDir, `${convId}.db`), 'summary=IDLE')
  writeFileSync(join(convDir, `${convId}.db-wal`), 'wal')
  writeFileSync(join(convDir, `${convId}.pb`), 'pb')
  writeFileSync(join(gemini, 'oauth_creds.json'), '{"token":"real"}')
  writeFileSync(join(home, 'antigravity_state.pbtxt'), 'state')

  const sandbox = createHistorySandbox(convId, 'antigravity', convDir)
  assert.ok(sandbox)
  t.after(() => rmSync(sandbox.root, { recursive: true, force: true }))
  assert.equal(sandbox.geminiDir, join(sandbox.root, '.gemini'))

  const copiedConv = join(sandbox.geminiDir, 'antigravity', 'conversations', `${convId}.db`)
  assert.equal(readFileSync(copiedConv, 'utf8'), 'summary=IDLE')
  assert.notEqual(statSync(copiedConv).ino, statSync(join(convDir, `${convId}.db`)).ino)
  assert.equal(readFileSync(join(sandbox.geminiDir, 'oauth_creds.json'), 'utf8'), '{"token":"real"}')

  // Whatever session/load writes stays in the copy, so a running summary row survives.
  writeFileSync(copiedConv, 'summary=RUNNING')
  assert.equal(readFileSync(join(convDir, `${convId}.db`), 'utf8'), 'summary=IDLE')
})

test('antigravity reads the IDE model and a waiting ask_question from the conversation DB', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-db-meta-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, '.gemini', 'antigravity')
  const convDir = join(home, 'conversations')
  const stateDir = join(root, 'state')
  const workspace = join(root, 'workspace')
  const overlayDir = join(stateDir, 'antigravity')
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(overlayDir, { recursive: true })

  const at = '2026-12-08T17:00:00.000Z'
  const convId = 'c0ffee00-0000-4000-8000-000000000004'
  writeFileSync(join(overlayDir, `${convId}.json`), JSON.stringify({
    cwd: workspace, createdAt: at, updatedAt: at, queue: [],
    model: 'gemini-pro-orchestrator-neon', modelSelectedAt: '2026-12-08T16:00:00.000Z',
    turns: [{
      id: 'turn-1', startedAt: Date.parse(at) / 1000, completedAt: Date.parse(at) / 1000,
      status: 'completed',
      items: [{ type: 'userMessage', id: 'user-1', content: [{ type: 'text', text: 'hi' }], at }],
    }],
  }))

  const varint = (value) => {
    const bytes = []
    while (value > 127) { bytes.push((value & 127) | 128); value = Math.floor(value / 128) }
    bytes.push(value)
    return Buffer.from(bytes)
  }
  const pbVarint = (field, value) => Buffer.concat([varint(field << 3), varint(value)])
  const pbBytes = (field, data) => Buffer.concat([varint((field << 3) | 2), varint(data.length), data])
  const toolCall = Buffer.concat([
    pbBytes(1, Buffer.from('call_ask')),
    pbBytes(2, Buffer.from('ask_question')),
    pbBytes(3, Buffer.from(JSON.stringify({
      questions: [{ question: 'Which color?', options: ['Red', 'Blue'], is_multi_select: false }],
    }))),
  ])
  const askPayload = Buffer.concat([pbVarint(1, 132), pbBytes(5, pbBytes(4, toolCall))])
  const modelData = Buffer.concat([
    pbBytes(19, Buffer.from('gemini-4-neon')),
    pbBytes(21, Buffer.from('Gemini 4 Neon (High)')),
  ])

  const conversation = new DatabaseSync(join(convDir, `${convId}.db`))
  conversation.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 0, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);`)
  conversation.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(1, 132, 6, askPayload)
  conversation.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(1, modelData)
  const summaries = new DatabaseSync(join(home, 'conversation_summaries.db'))
  summaries.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  summaries.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, \'\', 0)').run(
    convId, 'Ask Test', 'hi', JSON.stringify([`file://${workspace}`]), 'CASCADE_RUN_STATUS_IDLE',
    at, at, 'antigravity',
  )
  summaries.close()

  const binary = join(root, 'agy')
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  const bridge = await loadAntigravityConversations(stateDir, {
    home, configuredBinary: binary, launch: () => { throw Error('unexpected launch') },
  })

  const [thread] = (await bridge.catalog()).threads
  assert.equal(thread.modelSelection.model, 'gemini-4-neon')
  assert.deepEqual(thread.modelSelection.options, [{ id: 'reasoningEffort', value: 'high' }])
  assert.equal(thread.status, 'running')
  assert.equal(thread.blockedOnThreadWait, true)

  const detail = await bridge.detail(`antigravity:${convId}`, { bounded: true })
  const askItem = detail.projection.turnItems.find((item) =>
    item.type === 'assistant_message' && item.text.includes('Which color?'))
  assert.ok(askItem)
  assert.match(askItem.text, /- Red\n- Blue/)
  assert.match(askItem.text, /waiting for your answer on this Mac/)

  // The IDE answers an ask by appending a user step; the waiting state clears with it.
  conversation.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(
    2, 14, 3, pbBytes(19, pbBytes(12, pbBytes(1, pbBytes(60, pbVarint(1, 1556))))),
  )
  // Desktop saves Orchestrator in the prompt config and reports Neon as the worker.
  conversation.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(2, Buffer.concat([
    pbBytes(1, modelData),
    pbBytes(3, pbBytes(28, Buffer.from('gemini-4-neon-high'))),
  ]))
  const [answered] = (await bridge.catalog()).threads
  assert.equal(answered.modelSelection.model, 'gemini-pro-orchestrator-neon')
  assert.equal(answered.modelSelection.options, undefined)
  assert.notEqual(answered.status, 'running')
  assert.notEqual(answered.blockedOnThreadWait, true)
  const answeredDetail = await bridge.detail(`antigravity:${convId}`, { bounded: true })
  assert.equal(answeredDetail.projection.turnItems.some((item) =>
    item.text?.includes('waiting for your answer on this Mac')), false)

  // Hub sends can omit the old prompt config marker. The worker must not
  // replace the user's saved orchestrator in either phone projection.
  conversation.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)').run(3, 14, 3, Buffer.alloc(0))
  conversation.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(3,
    pbBytes(3, pbBytes(28, Buffer.from('gemini-flash-worker-agy'))))
  conversation.close()
  const [worker] = (await bridge.catalog()).threads
  assert.equal(worker.modelSelection.model, 'gemini-pro-orchestrator-neon')
  assert.equal((await bridge.detail(`antigravity:${convId}`)).projection.thread.modelSelection.model,
    'gemini-pro-orchestrator-neon')

})

test('antigravity IDE run timer does not jump when CASCADE_RUN_STATUS_RUNNING flips before last_user_input_time updates', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mobilecodex-agy-ide-timer-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'antigravity-home')
  const stateDir = join(root, 'state')
  const convDir = join(home, 'conversations')
  const workspace = join(root, 'workspace')
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const convId = 'c0ffee00-0000-4000-8000-000000000002'
  writeFileSync(join(convDir, `${convId}.pb`), 'stub')
  const prevTurnAt = '2026-12-05T07:00:00.000Z'
  const newTurnStartAt = '2026-12-05T07:01:00.000Z'
  const newTurnUserAt = '2026-12-05T07:01:01.000Z'

  const dbPath = join(home, 'conversation_summaries.db')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId, 'Timer Test', 'hi', JSON.stringify([`file://${workspace}`]), 'CASCADE_RUN_STATUS_IDLE',
    prevTurnAt, prevTurnAt, 'antigravity',
  )

  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
read -r request
echo '{"id":1,"result":{}}'
read -r request
echo '{"id":2,"result":{"models":{"availableModels":[]}}}'
`, { mode: 0o700 })

  const bridge = await loadAntigravityConversations(stateDir, { home, configuredBinary: binary })
  const idleList = await bridge.catalog()
  const idleThread = idleList.threads.find(item => item.id === `antigravity:${convId}`)
  assert.equal(idleThread?.status, 'completed')

  // New turn starts in IDE: status flips to RUNNING while last_user_input_time is still prevTurnAt (60s old)
  db.prepare(`UPDATE conversation_summaries SET status = ?, last_modified_time = ? WHERE conversation_id = ?`).run(
    'CASCADE_RUN_STATUS_RUNNING', newTurnStartAt, convId,
  )
  await new Promise(resolve => setTimeout(resolve, 1550))
  const runningList1 = await bridge.catalog()
  const runningThread1 = runningList1.threads.find(item => item.id === `antigravity:${convId}`)
  assert.equal(runningThread1?.status, 'running')
  assert.equal(runningThread1?.latestRunStartedAt, newTurnStartAt)

  // 1s later IDE updates last_user_input_time: timer and latestRunId must stay anchored at newTurnStartAt
  db.prepare(`UPDATE conversation_summaries SET last_modified_time = ?, last_user_input_time = ? WHERE conversation_id = ?`).run(
    newTurnUserAt, newTurnUserAt, convId,
  )
  await new Promise(resolve => setTimeout(resolve, 1550))
  const runningList2 = await bridge.catalog()
  const runningThread2 = runningList2.threads.find(item => item.id === `antigravity:${convId}`)
  assert.equal(runningThread2?.status, 'running')
  assert.equal(runningThread2?.latestRunStartedAt, newTurnStartAt)
  assert.equal(runningThread2?.latestRunId, runningThread1?.latestRunId)
  const changed = Promise.withResolvers()
  const watch = bridge.follow(runningThread2.id, () => changed.resolve())
  watch.connect()
  const timeout = setTimeout(() => changed.reject(Error('Missing idle update')), 5000)
  t.after(() => { clearTimeout(timeout); watch.stop(); bridge.close() })
  db.exec("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE'")
  await changed.promise
  const idle = (await bridge.detail(runningThread2.id)).projection
  assert.equal(idle.thread.status, 'completed')
  assert.equal(idle.thread.activeRunId, null)
  assert.equal(idle.thread.latestRunId, idle.runs.at(-1).id)
  assert.ok(idle.runs.every(run => run.status !== 'running'))
  db.close()
})

test('antigravity maps invoke_subagent to providerSubagent, counts active IDE subagents, and notifies catalog on DB updates', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mobilecodex-agy-subagent-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'antigravity-home')
  const convDir = join(home, 'conversations')
  const stateDir = join(root, 'state')
  const workspace = join(root, 'workspace')
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const parentId = 'c0ffee00-0000-4000-8000-000000000010'
  const child1 = 'c0ffee00-0000-4000-8000-000000000011'
  const child2 = 'c0ffee00-0000-4000-8000-000000000012'
  writeFileSync(join(convDir, `${parentId}.pb`), 'stub')
  const t0 = '2026-12-08T06:00:00.000Z'
  const t1 = '2026-12-08T06:01:00.000Z'

  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    parentId, 'Subagent Parent', 'done', JSON.stringify([`file://${workspace}`]), 'CASCADE_RUN_STATUS_IDLE',
    t0, t0, 'antigravity',
  )
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
    child1, '', '', JSON.stringify([`file://${workspace}`]), 'CASCADE_RUN_STATUS_RUNNING',
    t0, '0001-01-01 00:00:00+00:00', 'antigravity', parentId,
  )
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`).run(
    child2, '', '', JSON.stringify([`file://${workspace}`]), 'CASCADE_RUN_STATUS_RUNNING',
    t0, '0001-01-01 00:00:00+00:00', 'antigravity', parentId,
  )

  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
if [ "$1" = "acp" ]; then
  read -r req1
  echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
  read -r req2
  echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"${parentId}"}}'
  read -r req3
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call","toolCallId":"sub1","name":"invoke_subagent","status":"inProgress","rawInput":{"TypeName":"research","Role":"Backend Audit","Prompt":"Audit backend bugs"}}}}'
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"tool_call_update","toolCallId":"sub1","name":"invoke_subagent","status":"completed","rawOutput":{"output":"Found 2 bugs","childConversationId":"${child1}"}}}}'
  echo '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
  exit 0
fi
read -r req1
echo '{"id":1,"result":{}}'
read -r req2
echo '{"id":2,"result":{"models":{"availableModels":[]}}}'
`, { mode: 0o700 })

  const bridge = await loadAntigravityConversations(stateDir, { home, configuredBinary: binary })
  const list1 = await bridge.catalog()
  const parent1 = list1.threads.find(item => item.id === `antigravity:${parentId}`)
  assert.equal(parent1?.status, 'completed')
  assert.equal(parent1?.activeSubagentCount, 2)
  assert.equal(parent1?.pendingBackgroundTasks?.length, 2)
  assert.equal(parent1?.pendingBackgroundTasks?.every(task => task.kind === 'subagent'), true)
  assert.deepEqual(
    parent1?.pendingBackgroundTasks?.map(task => task.childThreadId).sort(),
    [`antigravity:${child1}`, `antigravity:${child2}`].sort(),
  )
  // Child threads are omitted from catalog, yet readable via detail() and projected on parent.
  assert.equal(list1.threads.some(item => item.id === `antigravity:${child1}`), false)
  const childDetail = await bridge.detail(`antigravity:${child1}`)
  assert.equal(childDetail.projection.thread.lineage.relationshipToParent, 'subagent')
  assert.equal(childDetail.projection.thread.lineage.parentThreadId, `antigravity:${parentId}`)
  const parentDetail = await bridge.detail(`antigravity:${parentId}`)
  assert.equal(parentDetail.projection.subagents.filter(s => s.status === 'running').length, 2)
  assert.deepEqual(
    parentDetail.projection.subagents.map(s => s.childThreadId).sort(),
    [`antigravity:${child1}`, `antigravity:${child2}`].sort(),
  )

  // Verify DB watcher notifies catalogListeners when a done thread is appended to in IDE
  let catalogNotified = false
  const stopListen = bridge.onCatalogChange(() => { catalogNotified = true })
  const revBefore = bridge.revision()
  db.prepare("UPDATE conversation_summaries SET status = 'CASCADE_RUN_STATUS_IDLE', last_modified_time = ? WHERE conversation_id = ?").run(t1, child1)
  db.prepare(`UPDATE conversation_summaries SET status = ?, last_modified_time = ? WHERE conversation_id = ?`).run(
    'CASCADE_RUN_STATUS_RUNNING', t1, parentId,
  )
  for (let i = 0; i < 20 && !catalogNotified; i++) {
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  stopListen()
  assert.equal(catalogNotified, true)
  assert.equal(bridge.revision() > revBefore, true)
  const list2 = await bridge.catalog()
  const parent2 = list2.threads.find(item => item.id === `antigravity:${parentId}`)
  assert.equal(parent2?.status, 'running')

  const linkedChildren = (await bridge.detail(`antigravity:${parentId}`)).projection.subagents
  assert.equal(linkedChildren.find(child => child.childThreadId === `antigravity:${child1}`)?.status, 'completed')
  assert.equal(linkedChildren.find(child => child.childThreadId === `antigravity:${child2}`)?.status, 'running')

  // Verify ACP invoke_subagent maps to providerSubagent -> projected subagents
  const id = `antigravity:${parentId}`
  const finished = Promise.withResolvers()
  let stopped = false
  const watch = bridge.follow(id, () => {
    if (stopped) return
    void bridge.detail(id).then(snapshot => {
      if (snapshot.projection.subagents.some(item => item.title === 'Backend Audit' && item.status === 'completed')) {
        finished.resolve(snapshot)
      }
    }, finished.reject)
  })
  const deadline = setTimeout(() => finished.reject(Error("No subagent completion notification")), 10000)
  t.after(() => { clearTimeout(deadline); watch.stop(); bridge.close() })
  await bridge.prompt(id, 'req-sub', 'Check subagents')
  const detail = await finished.promise
  stopped = true
  clearTimeout(deadline)
  watch.stop()
  assert.equal(detail.projection.subagents.length, 1)
  assert.equal(detail.projection.subagents[0].childThreadId, `antigravity:${child1}`)
  assert.equal(detail.projection.subagents[0].title, 'Backend Audit')
  assert.equal(detail.projection.subagents[0].prompt, 'Audit backend bugs')
  assert.equal(detail.projection.turnItems.some(item => item.type === 'subagent'), true)
  db.close()
})

test('antigravity syncs desktop session model/effort and projects agent_thought_chunk reasoning', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mobilecodex-agy-model-thought-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'antigravity-home')
  const convDir = join(home, 'conversations')
  const stateDir = join(root, 'state')
  const workspace = join(root, 'workspace')
  mkdirSync(convDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })

  const convId = 'c0ffee00-0000-4000-8000-000000000020'
  writeFileSync(join(convDir, `${convId}.pb`), 'stub')
  const at = '2026-12-08T06:00:00.000Z'

  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId, 'Model & Thought', 'hi', JSON.stringify([`file://${workspace}`]), 'CASCADE_RUN_STATUS_IDLE',
    at, at, 'antigravity',
  )
  db.close()

  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
if [ "$1" = "acp" ]; then
  read -r req1
  echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1}}'
  read -r req2
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"Think about this"}}}}'
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_thought_chunk","content":{"type":"text","text":"Step 1: check logs"}}}}'
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"Done."}}}}'
  echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"${convId}","models":{"currentModelId":"claude-opus-5-5-medium"}}}'
  exit 0
fi
read -r req1
echo '{"id":1,"result":{}}'
read -r req2
echo '{"id":2,"result":{"models":{"availableModels":[{"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},{"modelId":"claude-opus-5-5-medium","name":"Claude Opus 5.5 (Medium)"}],"currentModelId":"gemini-4-neon-high"}}}'
`, { mode: 0o700 })

  const bridge = await loadAntigravityConversations(stateDir, { home, configuredBinary: binary })
  let catalogChanged = false
  const stopListen = bridge.onCatalogChange(() => { catalogChanged = true })
  const detail = await bridge.detail(`antigravity:${convId}`)
  stopListen()

  const reasoningItem = detail.projection.turnItems.find(item => item.type === 'reasoning')
  assert.equal(reasoningItem?.text, 'Step 1: check logs')
  assert.equal(catalogChanged, true)

  const list = await bridge.catalog()
  const thread = list.threads.find(item => item.id === `antigravity:${convId}`)
  assert.equal(thread?.modelSelection?.model, 'claude-opus-5-5')
  assert.deepEqual(thread?.modelSelection?.options, [{ id: 'reasoningEffort', value: 'medium' }])
})

test('antigravity print mode projects thinking/tools/subagents and salvages thought on error', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-print-rich-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const state = join(root, 'state')
  const workspace = join(root, 'repo')
  const fakeBin = join(root, 'agy')
  mkdirSync(state, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 })

  const { launch } = fakeLaunch([
    (child) => {
      child.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_thought', text_delta: 'Analyzing repo...' },
      }) + '\n')
      child.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool_call',
          toolCallId: 'sub-print-1',
          name: 'invoke_subagent',
          status: 'inProgress',
          rawInput: { Role: 'Code Auditor', Prompt: 'Scan bridge' },
        },
      }) + '\n')
      child.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: {
          step_type: 'tool_call_update',
          toolCallId: 'sub-print-1',
          name: 'invoke_subagent',
          status: 'completed',
          rawOutput: 'All clear',
        },
      }) + '\n')
      child.stdout.write(JSON.stringify({
        event: 'step_update',
        step_update: { step_type: 'agent_thought', text_delta: 'Trailing thought before crash' },
      }) + '\n')
      child.stdout.end()
      queueMicrotask(() => child.emit('close', 1))
    },
  ])

  const bridge = await loadAntigravityConversations(state, {
    home: join(root, 'agy-home'),
    configuredBinary: fakeBin,
    launch,
  })
  t.after(() => bridge.close())
  const req = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const threadId = await bridge.create(workspace, req, {})
  await bridge.prompt(threadId, req, 'Audit print mode')

  let detail
  for (let i = 0; i < 50; i += 1) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status !== 'running') break
    await new Promise(r => setTimeout(r, 10))
  }
  assert.equal(detail.projection.thread.status, 'failed')
  assert.equal(detail.projection.subagents.length, 1)
  assert.equal(detail.projection.subagents[0].title, 'Code Auditor')
  const reasoningTexts = detail.projection.turnItems
    .filter(item => item.type === 'reasoning')
    .map(item => item.text)
  assert.ok(reasoningTexts.includes('Analyzing repo...'))
  assert.ok(reasoningTexts.includes('Trailing thought before crash'))
})


test('Antigravity keeps the phone message ID in running and paused queues without a chat bubble', { timeout: 5000 }, async (t) => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-queue-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const binary = join(root, 'agy')
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const launched = Promise.withResolvers()
  const { launch, calls } = fakeLaunch([child => launched.resolve(child)])
  const bridge = await loadAntigravityConversations(join(root, 'state'), {
    home: join(root, 'home'), configuredBinary: binary, launch,
  })
  t.after(() => bridge.close())
  const first = '11111111-1111-4111-8111-111111111111'
  const threadId = await bridge.create(root, first)
  await bridge.prompt(threadId, first, 'Working')
  const child = await launched.promise
  const enqueue = messageId => bridge.dispatch({
    type: 'message.dispatch', threadId, messageId, text: 'Same message',
    dispatchMode: { type: 'queue_after_active' },
  })
  const check = async (ids, held) => {
    const { projection } = await bridge.detail(threadId, { bounded: true, allowStale: true })
    const queued = projection.runs.filter(run => run.status === 'queued')
    assert.deepEqual(queued.map(run => run.userMessageId), ids)
    assert.ok(queued.every(run => Boolean(run.queueHeld) === held))
    for (const id of ids) {
      assert.equal(projection.messages.filter(message => message.id === id).length, 1)
      assert.ok(!projection.visibleTurnItems.some(row => row.item.id === id))
    }
    assert.equal(calls.length, 1)
  }
  const second = '22222222-2222-4222-8222-222222222222'
  await enqueue(second)
  await enqueue(second)
  await check([second], false)
  const paused = Promise.withResolvers()
  const stop = bridge.onCatalogChange(() => paused.resolve())
  child.stdout.end()
  child.emit('close', 1)
  await paused.promise
  stop()
  const third = '33333333-3333-4333-8333-333333333333'
  await enqueue(third)
  await check([second, third], true)
})

test('Antigravity reconciles cached ACP replay with a live phone turn across repeated reads', { timeout: 10000 }, async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'agy-replay-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'antigravity')
  const state = join(root, 'state')
  const overlay = join(state, 'antigravity')
  const cache = join(overlay, 'history-cache')
  mkdirSync(cache, { recursive: true })
  const convId = 'c0ffee00-0000-4000-8000-000000000009'
  const threadId = 'antigravity:' + convId
  const messageId = '11111111-1111-4111-8111-111111111111'
  const text = 'What is next?'
  const at = new Date(Date.now() - 60000).toISOString()
  const old = Date.parse(at) / 1000
  const savedTurn = (id, startedAt, status, prompt) => ({
    id: threadId + ':run:' + id, startedAt, completedAt: startedAt + 1, status,
    items: [{ type: 'userMessage', id, content: [{ type: 'text', text: prompt }] }],
  })
  const failedId = '11111111-1111-4111-8111-111111111112'
  writeFileSync(join(overlay, convId + '.json'), JSON.stringify({
    cwd: root, conversationId: convId, createdAt: at, updatedAt: at, queue: [],
    turns: [
      savedTurn('11111111-1111-4111-8111-111111111113', old, 'completed', text),
      savedTurn(failedId, old + 20, 'failed', text),
    ],
  }))
  const dir = join(root, 'antigravity-cli', 'conversations')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, convId + '.pb')
  const replay = times => {
    writeFileSync(file, 'x'.repeat(times.length))
    const info = statSync(file)
    writeFileSync(join(cache, convId + '.json'), JSON.stringify({
      version: `pb:${info.ino}:${info.mtimeMs}:${info.size}`,
      turns: times.map((startedAt, i) => ({
        id: threadId + ':acp:' + i, startedAt, completedAt: startedAt, status: 'completed',
        items: [{ type: 'userMessage', id: 'user-' + i, content: [{ type: 'text', text }] }],
      })),
    }))
  }
  replay([old])
  const binary = join(root, 'agy')
  writeFileSync(binary, `#!/bin/sh
if [ "$1" = acp ]; then
  read -r req
  echo '{"id":1,"result":{}}'
  read -r req
  echo '{"id":2,"result":{"models":{"currentModelId":"gemini-4-neon-high","availableModels":[{"modelId":"gemini-4-neon-high"},{"modelId":"gemini-pro-orchestrator-neon"}]}}}'
  exit 0
fi
echo "$@" > "${root}/args"
while [ ! -f "${root}/finish" ]; do sleep 0.02; done
echo '{"type":"assistant","uuid":"answer","message":{"content":[{"type":"text","text":"Finished"}]}}'
`, { mode: 0o700 })
  const bridge = await loadAntigravityConversations(state, { home, configuredBinary: binary })
  t.after(() => bridge.close())
  await bridge.dispatch({
    type: 'message.dispatch', threadId, messageId, text,
    modelSelection: { instanceId: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
  })
  const read = async () => (await bridge.detail(threadId)).projection
  const live = await read()
  assert.equal(live.runs.length, 3)
  assert.equal(live.runs[1].userMessageId, failedId)
  assert.equal(live.runs[1].status, 'failed')
  assert.equal((await read()).runs.length, 3)
  replay([old, Math.floor(Date.parse(live.thread.latestRunStartedAt) / 1000)])
  for (let i = 0; i < 3; i++) {
    const p = await read()
    assert.equal(p.runs.length, 3)
    assert.equal(p.runs[2].userMessageId, messageId)
    assert.equal(p.runs[2].id, p.thread.activeRunId)
    assert.equal(p.runs[2].status, 'running')
  }
  writeFileSync(join(root, 'finish'), '')
  let done
  for (let i = 0; i < 100; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
    done = await read()
    if (done.thread.status !== 'running') break
  }
  assert.match(readFileSync(join(root, 'args'), 'utf8'), /--model gemini-pro-orchestrator-neon/)
  assert.equal(done.thread.status, 'completed')
  assert.equal(done.thread.activeRunId, null)
  assert.equal(done.runs.length, 3)
  assert.equal(done.runs[1].userMessageId, failedId)
  assert.equal(done.runs[1].status, 'failed')
  assert.equal(done.runs[2].status, 'completed')
  assert.equal(done.runs[2].userMessageId, messageId)
  assert.ok(done.turnItems.some(item => item.text === 'Finished'))
})

function createMockHubRequest(handler) {
  const requests = []
  const requestImpl = (options, onResponse) => {
    const req = new EventEmitter()
    req.destroyed = false
    req.destroy = () => { req.destroyed = true }
    req.end = (bodyBuf) => {
      const rawBody = bodyBuf ? Buffer.from(bodyBuf).toString('utf8') : ''
      const parsed = rawBody ? JSON.parse(rawBody) : {}
      const method = String(options.path || '').split('/').pop()
      const call = { port: options.port, method, headers: options.headers, body: parsed }
      requests.push(call)
      queueMicrotask(() => {
        if (req.destroyed) return
        let out
        try {
          out = handler(call)
        } catch (err) {
          req.emit('error', err)
          return
        }
        if (out?.networkError) {
          req.emit('error', new Error(out.networkError))
          return
        }
        const res = new EventEmitter()
        res.statusCode = out?.status ?? 200
        res.headers = out?.headers ?? {}
        res.destroy = () => { res.destroyed = true }
        onResponse(res)
        if (!res.destroyed) {
          const text = typeof out?.rawText === 'string' ? out.rawText : JSON.stringify(out?.body ?? {})
          res.emit('data', Buffer.from(text, 'utf8'))
          if (!res.destroyed) res.emit('end')
        }
      })
    }
    return req
  }
  return { requestImpl, requests }
}

function setupDesktopConversation(root, convId, { status = 'CASCADE_RUN_STATUS_IDLE' } = {}) {
  const { DatabaseSync } = require('node:sqlite')
  const home = join(root, '.gemini', 'antigravity')
  const convDir = join(home, 'conversations')
  const daemonDir = join(home, 'daemon')
  const workspace = join(root, 'repo')
  const stateDir = join(root, 'state')
  mkdirSync(convDir, { recursive: true })
  mkdirSync(daemonDir, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(join(convDir, `${convId}.db`), 'stub')
  const at = '2026-12-20T10:00:00.000Z'
  const db = new DatabaseSync(join(home, 'conversation_summaries.db'))
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT,
    last_modified_time TEXT, last_user_input_time TEXT, app_data_dir TEXT,
    parent_conversation_id TEXT, killed INTEGER
  )`)
  db.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', 0)`).run(
    convId, 'Desktop Hub Chat', 'hello', JSON.stringify([`file://${workspace}`]), status,
    at, at, 'antigravity',
  )
  db.close()
  const binary = join(root, 'agy')
  writeFileSync(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
  return { home, daemonDir, workspace, stateDir, binary }
}

test('antigravity hub skips stale PIDs, sends to a long desktop conversation via Hub without downloading its history', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-hub-live-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const convId = 'd0000001-0000-4000-8000-000000000001'
  const threadId = `antigravity:${convId}`
  const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)

  // Stale hub file (dead PID) + live hub file
  writeFileSync(join(daemonDir, 'hub_63217.json'), JSON.stringify({
    pid: 999999, httpPort: 63217, csrfToken: 'stale-token', subclientType: 'hub',
  }))
  writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token', subclientType: 'hub',
  }))

  let pollStage = 0
  const baselineCount = 1701
  const steps = []
  let trajStatus = 'CASCADE_RUN_STATUS_IDLE'
  const sendPayloads = []

  const { requestImpl, requests } = createMockHubRequest((call) => {
    if (call.port !== 55706) return { networkError: 'ECONNREFUSED' }
    if (call.headers['x-codeium-csrf-token'] !== 'live-token') return { status: 401, body: { code: 'unauthenticated' } }
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetAvailableModels') {
      return {
        body: {
          response: {
            models: {
              'claude-sonnet-5-5-low': { model: 'MODEL_PLACEHOLDER_M403', label: 'Claude Sonnet 5.5 (Low)' },
            },
          },
        },
      }
    }
    if (call.method === 'SendUserCascadeMessage') {
      sendPayloads.push(call.body)
      trajStatus = 'CASCADE_RUN_STATUS_RUNNING'
      pollStage = 1
      return { body: {} }
    }
    if (call.method === 'GetConversationMetadata') {
      return { body: { numSteps: baselineCount } }
    }
    if (call.method === 'GetCascadeTrajectorySteps') {
      if (call.body.stepOffset !== baselineCount) return { headers: { 'content-length': String(34 * 1024 * 1024) } }
      if (pollStage === 1) {
        pollStage = 2
        steps.push({
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: new Date().toISOString() },
          userInput: { items: [{ text: 'Ping via hub' }] },
        })
        steps.push({
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_GENERATING',
          metadata: { createdAt: new Date().toISOString() },
          plannerResponse: { thinking: 'Checking hub...', response: 'Part 1' },
        })
      } else if (pollStage === 2) {
        pollStage = 3
        steps[steps.length - 1] = {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: new Date().toISOString(), completedAt: new Date().toISOString() },
          plannerResponse: { thinking: 'Checking hub...', response: 'Part 1 + Part 2' },
        }
        trajStatus = 'CASCADE_RUN_STATUS_IDLE'
      }
      return { body: { steps } }
    }
    if (call.method === 'GetAllCascadeTrajectories') {
      return { body: { trajectorySummaries: { [convId]: { status: trajStatus } } } }
    }
    return { status: 404, body: { code: 'not_found' } }
  })

  // Seed override with explicit model selection so cascadeConfig.planModel is exercised
  mkdirSync(join(stateDir, 'antigravity'), { recursive: true })
  writeFileSync(join(stateDir, 'antigravity', `${convId}.json`), JSON.stringify({
    cwd: join(root, 'repo'),
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: new Date().toISOString(),
    model: 'claude-sonnet-5-5',
    effort: 'low',
    modelSelectedAt: new Date().toISOString(),
    queue: [],
  }))

  let acpSpawned = 0
  const bridge = await loadAntigravityConversations(stateDir, {
    home,
    configuredBinary: binary,
    launch: () => { acpSpawned++; throw Error('ACP should not be spawned when Hub is live') },
    hubDaemonDirs: [daemonDir],
    hubRequestImpl: requestImpl,
    hubPidAlive: pid => pid === process.pid,
    hubPollIntervalMs: 15,
    hubDeliveryTimeoutMs: 1_000,
  })
  t.after(() => bridge.close())

  const msgId = 'd1111111-1111-4111-8111-111111111111'
  await bridge.prompt(threadId, msgId, 'Ping via hub')

  for (let i = 0; i < 80 && sendPayloads.length === 0; i++) {
    await new Promise(r => setTimeout(r, 15))
  }
  let detail
  for (let i = 0; i < 80; i++) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status === 'completed') break
    await new Promise(r => setTimeout(r, 15))
  }

  assert.equal(acpSpawned, 0)
  assert.equal(requests.some(r => r.port === 63217), false)
  assert.equal(sendPayloads.length, 1)
  assert.deepEqual(sendPayloads[0], {
    cascadeId: convId,
    items: [{ text: 'Ping via hub' }],
    cascadeConfig: { plannerConfig: { planModel: 'MODEL_PLACEHOLDER_M403' } },
    clientMessageId: msgId,
  })
  const pollOffsets = requests
    .filter(r => r.method === 'GetCascadeTrajectorySteps' && r.body?.stepOffset != null)
    .map(r => r.body.stepOffset)
  assert.ok(pollOffsets.length > 0)
  assert.ok(pollOffsets.every(offset => offset === baselineCount))
  const beforeSend = requests.slice(0, requests.findIndex(r => r.method === 'SendUserCascadeMessage'))
  assert.ok(beforeSend.some(r => r.method === 'GetConversationMetadata'))
  assert.ok(beforeSend.every(r => r.method !== 'GetCascadeTrajectorySteps'))
  assert.equal(detail.projection.thread.status, 'completed')
  assert.equal(detail.projection.runs.length, 1)
  assert.ok(detail.projection.turnItems.some(item => item.type === 'assistant_message' && item.text === 'Part 1 + Part 2'))
  assert.ok(detail.projection.turnItems.some(item => item.type === 'reasoning' && item.text === 'Checking hub...'))
})

test('antigravity hub fails cleanly on unmappable explicit model without falling back to ACP', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-hub-badmodel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const convId = 'd0000002-0000-4000-8000-000000000002'
  const threadId = `antigravity:${convId}`
  const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)

  writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token',
  }))
  mkdirSync(join(stateDir, 'antigravity'), { recursive: true })
  writeFileSync(join(stateDir, 'antigravity', `${convId}.json`), JSON.stringify({
    cwd: join(root, 'repo'),
    createdAt: '2026-12-20T10:00:00.000Z',
    updatedAt: new Date().toISOString(),
    model: 'unknown-model-xyz',
    effort: 'high',
    modelSelectedAt: new Date().toISOString(),
    queue: [],
  }))

  let sentCount = 0
  let acpSpawned = 0
  const { requestImpl } = createMockHubRequest((call) => {
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetConversationMetadata') return { body: { trajectoryId: 'desktop' } }
    if (call.method === 'GetAvailableModels') return { body: { response: { models: {} } } }
    if (call.method === 'SendUserCascadeMessage') { sentCount++; return { body: {} } }
    return { body: {} }
  })

  const bridge = await loadAntigravityConversations(stateDir, {
    home,
    configuredBinary: binary,
    launch: () => { acpSpawned++; throw Error('ACP should not be spawned') },
    hubDaemonDirs: [daemonDir],
    hubRequestImpl: requestImpl,
    hubPidAlive: () => true,
    hubPollIntervalMs: 15,
  })
  t.after(() => bridge.close())

  await bridge.prompt(threadId, 'd2222222-2222-4222-8222-222222222222', 'Hello')
  let detail
  for (let i = 0; i < 60; i++) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status === 'failed') break
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(detail.projection.thread.status, 'failed')
  assert.equal(sentCount, 0)
  assert.equal(acpSpawned, 0)
})

test('antigravity hub fails cleanly on missing USER_INPUT delivery or 429 error without ACP fallback', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  for (const mode of ['missing-user-input', 'quota-429']) {
    await t.test(mode, async t => {
      const root = mkdtempSync(join(tmpdir(), `mc-agy-hub-${mode}-`))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const convId = 'd0000003-0000-4000-8000-000000000003'
      const threadId = `antigravity:${convId}`
      const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)
      writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
        pid: process.pid, httpPort: 55706, csrfToken: 'live-token',
      }))

      let sent = false
      let acpSpawned = 0
      const { requestImpl } = createMockHubRequest((call) => {
        if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
        if (call.method === 'GetConversationMetadata') return { body: { numSteps: 0 } }
        if (call.method === 'SendUserCascadeMessage') { sent = true; return { body: {} } }
        if (call.method === 'GetCascadeTrajectorySteps') {
          if (sent && mode === 'quota-429') {
            return {
              body: {
                steps: [{
                  type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE',
                  status: 'CORTEX_STEP_STATUS_ERROR',
                  metadata: { createdAt: new Date().toISOString() },
                  errorMessage: { error: { userErrorMessage: 'Quota exhausted (429)' } },
                }],
              },
            }
          }
          return { body: { steps: [] } }
        }
        return { body: { trajectory: { status: 'CASCADE_RUN_STATUS_IDLE' } } }
      })

      const bridge = await loadAntigravityConversations(stateDir, {
        home,
        configuredBinary: binary,
        launch: () => { acpSpawned++; throw Error('ACP must never run after Hub send') },
        hubDaemonDirs: [daemonDir],
        hubRequestImpl: requestImpl,
        hubPidAlive: () => true,
        hubPollIntervalMs: 10,
        hubDeliveryTimeoutMs: 60,
      })
      t.after(() => bridge.close())

      await bridge.prompt(threadId, 'd3333333-3333-4333-8333-333333333333', 'Check guardrail')
      let detail
      for (let i = 0; i < 80; i++) {
        detail = await bridge.detail(threadId)
        if (detail.projection.thread.status === 'failed') break
        await new Promise(r => setTimeout(r, 15))
      }
      assert.equal(detail.projection.thread.status, 'failed')
      assert.equal(acpSpawned, 0)
      if (mode === 'quota-429') {
        assert.ok(JSON.stringify(detail.projection).includes('Quota exhausted (429)'))
      } else {
        assert.ok(JSON.stringify(detail.projection).includes('did not confirm delivery'))
      }
    })
  }
})

test('antigravity hub cancellation invokes CancelCascadeInvocation and marks turn interrupted', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-hub-cancel-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const convId = 'd0000004-0000-4000-8000-000000000004'
  const threadId = `antigravity:${convId}`
  const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)
  writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token',
  }))

  let sent = false
  let cancelledCascadeId = null
  const { requestImpl } = createMockHubRequest((call) => {
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetConversationMetadata') return { body: { numSteps: 0 } }
    if (call.method === 'SendUserCascadeMessage') { sent = true; return { body: {} } }
    if (call.method === 'CancelCascadeInvocation') {
      cancelledCascadeId = call.body?.cascadeId
      return { body: {} }
    }
    if (call.method === 'GetCascadeTrajectorySteps') {
      if (!sent) return { body: { steps: [] } }
      return {
        body: {
          steps: [
            {
              type: 'CORTEX_STEP_TYPE_USER_INPUT',
              status: 'CORTEX_STEP_STATUS_DONE',
              metadata: { createdAt: new Date().toISOString() },
              userInput: { items: [{ text: 'Long task' }] },
            },
            {
              type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
              status: 'CORTEX_STEP_STATUS_GENERATING',
              metadata: { createdAt: new Date().toISOString() },
              plannerResponse: { response: 'Still working...' },
            },
          ],
        },
      }
    }
    if (call.method === 'GetAllCascadeTrajectories') {
      return { body: { trajectorySummaries: { [convId]: { status: 'CASCADE_RUN_STATUS_RUNNING' } } } }
    }
    return { body: {} }
  })

  const bridge = await loadAntigravityConversations(stateDir, {
    home,
    configuredBinary: binary,
    launch: () => { throw Error('ACP should not be spawned') },
    hubDaemonDirs: [daemonDir],
    hubRequestImpl: requestImpl,
    hubPidAlive: () => true,
    hubPollIntervalMs: 15,
  })
  t.after(() => bridge.close())

  await bridge.prompt(threadId, 'd4444444-4444-4444-8444-444444444444', 'Long task')
  for (let i = 0; i < 40; i++) {
    const snap = await bridge.detail(threadId)
    if (snap.projection.turnItems.some(item => item.text === 'Still working...')) break
    await new Promise(r => setTimeout(r, 15))
  }

  await bridge.dispatch({ type: 'thread.stop', threadId })
  let detail
  for (let i = 0; i < 60; i++) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status === 'interrupted') break
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(cancelledCascadeId, convId)
  assert.equal(detail.projection.thread.status, 'interrupted')
})

test('antigravity uses ACP for explicit permissions or an unavailable Hub conversation', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  for (const mode of ['offline', 'not-found', 'oversized', 'supervised']) {
    await t.test(mode, async t => {
      const root = mkdtempSync(join(tmpdir(), `mc-agy-hub-fallback-${mode}-`))
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const convId = 'd0000005-0000-4000-8000-000000000005'
      const threadId = `antigravity:${convId}`
      const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)

      if (mode !== 'offline') {
        writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
          pid: process.pid, httpPort: 55706, csrfToken: 'live-token',
        }))
      }

      const { requestImpl } = createMockHubRequest((call) => {
        if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
        if (call.method === 'GetConversationMetadata') {
          if (mode === 'not-found') return { status: 404, body: { code: 'not_found', message: 'not found' } }
          if (mode === 'oversized') return { status: 500, body: { code: 'resource_exhausted', message: 'response exceeds 4MB max size' } }
        }
        return { body: {} }
      })

      const { launch, calls } = fakeAcpLaunch((child, msg) => {
        if (msg.id === 1) child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }) + '\n')
        else if (msg.id === 2) child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { sessionId: convId } }) + '\n')
        else if (msg.id === 4) {
          child.stdout.write(JSON.stringify({
            jsonrpc: '2.0', method: 'session/update',
            params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ACP fallback (${mode})` } } },
          }) + '\n')
          child.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } }) + '\n')
        }
      })

      const bridge = await loadAntigravityConversations(stateDir, {
        home,
        configuredBinary: binary,
        launch,
        hubDaemonDirs: [daemonDir],
        hubRequestImpl: requestImpl,
        hubPidAlive: () => true,
      })
      t.after(() => bridge.close())

      if (mode === 'supervised') {
        await bridge.dispatch({ type: 'thread.runtime-mode.set', threadId, runtimeMode: 'approval-required' })
      }
      await bridge.prompt(threadId, 'd5555555-5555-4555-8555-555555555555', 'Fallback check')
      let detail
      for (let i = 0; i < 60; i++) {
        detail = await bridge.detail(threadId)
        if (['completed', 'failed'].includes(detail.projection.thread.status)) break
        await new Promise(r => setTimeout(r, 15))
      }
      if (mode === 'oversized') {
        assert.equal(calls.length, 0)
        assert.equal(detail.projection.thread.status, 'failed')
        assert.match(JSON.stringify(detail.projection), /response exceeds 4MB max size/)
        return
      }
      assert.equal(calls.length, 1)
      assert.ok(calls[0].args.includes('acp'))
      if (mode === 'supervised') assert.ok(!calls[0].args.includes('--dangerously-skip-permissions'))
      assert.equal(detail.projection.thread.status, 'completed')
      assert.ok(detail.projection.turnItems.some(item => item.text === `ACP fallback (${mode})`))
    })
  }
})

test('antigravity hub resolves a base model to its default effort and compacts embedded media', async t => {
  const { createAntigravityHub, buildTurnsFromHubSteps } = await import('../bridge/antigravity-hub.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-hub-resolve-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const daemonDir = join(root, 'daemon')
  mkdirSync(daemonDir, { recursive: true })
  writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token',
  }))
  const { requestImpl } = createMockHubRequest((call) => {
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetAvailableModels') {
      return {
        body: {
          response: {
            models: {
              'claude-sonnet-5-5-low': { model: 'MODEL_PLACEHOLDER_M403', label: 'Claude Sonnet 5.5 (Low)' },
              'claude-sonnet-5-5-medium': { model: 'MODEL_PLACEHOLDER_M404', label: 'Claude Sonnet 5.5 (Medium)' },
              'claude-sonnet-5-5-high': { model: 'MODEL_PLACEHOLDER_M405', label: 'Claude Sonnet 5.5 (High)' },
            },
          },
        },
      }
    }
    return { body: {} }
  })
  const hub = createAntigravityHub({
    daemonDirs: [daemonDir],
    requestImpl,
    pidAlive: pid => pid === process.pid,
  })
  t.after(() => hub.close())
  const resolved = await hub.resolveModelEnum('claude-sonnet-5-5', undefined)
  assert.equal(resolved?.enumModel, 'MODEL_PLACEHOLDER_M404')

  const turns = buildTurnsFromHubSteps('antigravity:test', [{
    type: 'CORTEX_STEP_TYPE_VIEW_FILE',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { createdAt: '2026-12-20T10:00:00.000Z' },
    viewFile: {
      absolutePathUri: 'file:///tmp/image.png',
      mediaData: { mimeType: 'image/png', inlineData: 'A'.repeat(5000) },
    },
  }])
  const item = turns[0].items[0]
  assert.equal(item.type, 'claudeTool')
  assert.equal(item.arguments.mediaData.mimeType, 'image/png')
  assert.equal(item.arguments.mediaData.inlineData, '[truncated]')
  assert.ok(JSON.stringify(item.arguments).length < 500)
})

test('antigravity hub completes turn waiting on background task and reconciles wakeup results', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const { buildTurnsFromHubSteps, collectActiveBackgroundTasks } = await import('../bridge/antigravity-hub.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-hub-bgtask-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const convId = 'd0000006-0000-4000-8000-000000000006'
  const threadId = `antigravity:${convId}`
  const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)
  const hubFile = join(daemonDir, 'hub_55706.json')
  writeFileSync(hubFile, JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token', subclientType: 'hub',
  }))

  const taskId = `${convId}/task-165`
  const t0 = new Date().toISOString()
  const steps = []
  let trajStatus = 'CASCADE_RUN_STATUS_IDLE'
  const { requestImpl } = createMockHubRequest((call) => {
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetConversationMetadata') return { body: { numSteps: 0 } }
    if (call.method === 'SendUserCascadeMessage') {
      steps.push(
        {
          type: 'CORTEX_STEP_TYPE_USER_INPUT',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: t0 },
          userInput: { items: [{ text: 'Run full test suite' }] },
        },
        {
          type: 'CORTEX_STEP_TYPE_GENERIC',
          status: 'CORTEX_STEP_STATUS_RUNNING',
          metadata: { createdAt: t0 },
          taskDetails: {
            id: taskId,
            summary: 'Run Godot test runner',
            logUri: `file:///tmp/${convId}/task-165.log`,
            progress: 'Running suite...',
          },
        },
        {
          type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
          status: 'CORTEX_STEP_STATUS_DONE',
          metadata: { createdAt: t0, completedAt: t0 },
          plannerResponse: { response: 'Waiting for background tests to finish.' },
        },
      )
      trajStatus = 'CASCADE_RUN_STATUS_IDLE'
      return { body: {} }
    }
    if (call.method === 'GetCascadeTrajectorySteps') {
      return { body: { steps } }
    }
    if (call.method === 'GetAllCascadeTrajectories') {
      return { body: { trajectorySummaries: { [convId]: { status: trajStatus } } } }
    }
    return { body: {} }
  })

  const bridge = await loadAntigravityConversations(stateDir, {
    home,
    configuredBinary: binary,
    launch: () => { throw Error('ACP should not be spawned') },
    hubDaemonDirs: [daemonDir],
    hubRequestImpl: requestImpl,
    hubPidAlive: pid => pid === process.pid,
    hubPollIntervalMs: 15,
    hubDeliveryTimeoutMs: 500,
    hubTurnIdleTimeoutMs: 150,
  })
  t.after(() => bridge.close())

  const msgId = 'd6666666-6662-4666-8666-666666666666'
  await bridge.prompt(threadId, msgId, 'Run full test suite')

  let detail
  for (let i = 0; i < 60; i++) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status === 'completed') break
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(detail.projection.thread.status, 'completed')
  assert.deepEqual(detail.projection.thread.pendingBackgroundTasks, [
    { taskId, kind: 'background_task', description: 'Run Godot test runner' },
  ])
  assert.ok(detail.projection.turnItems.some(item => item.text === 'Waiting for background tests to finish.'))
  assert.deepEqual((await bridge.catalog()).threads.find(t => t.id === threadId).pendingBackgroundTasks,
    detail.projection.thread.pendingBackgroundTasks)

  // A Hub can update a step in place without adding a step or advancing its timestamp.
  steps[1].status = 'CORTEX_STEP_STATUS_DONE'
  steps[2].plannerResponse.response = 'Suite just finished.'
  const inPlace = await bridge.detail(threadId)
  assert.deepEqual(inPlace.projection.thread.pendingBackgroundTasks, [])
  assert.ok(inPlace.projection.turnItems.some(item => item.text === 'Suite just finished.'))
  assert.equal(inPlace.projection.runs[0].userMessageId, msgId)
  steps[1].status = 'CORTEX_STEP_STATUS_RUNNING'

  // Background task finishes and wakes the model; subsequent detail() must show the wakeup reply.
  const t1 = new Date(Date.now() + 5_000).toISOString()
  steps.push(
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1, completedAt: t1 },
      systemMessage: {
        message: `[Message] timestamp=${t1} sender=${taskId} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId}" finished with result:\nCommand exited with code 0.`,
      },
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1, completedAt: t1 },
      plannerResponse: { response: 'All 22 tests passed.' },
    },
  )

  const after = await bridge.detail(threadId)
  assert.equal(after.projection.thread.status, 'completed')
  assert.deepEqual(after.projection.thread.pendingBackgroundTasks, [])
  assert.ok(after.projection.turnItems.some(item => item.text === 'All 22 tests passed.'))
  assert.equal(after.projection.runs[0].userMessageId, msgId)
  const taskItem = after.projection.turnItems.find(item => item.id === `${threadId}:ls-tool:1`)
  assert.equal(taskItem?.status, 'completed')

  // Verify canceled background tasks transition to interrupted and drop from active list.
  const cancelSteps = [
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t0 },
      userInput: { items: [{ text: 'Start task' }] },
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_RUNNING',
      metadata: { createdAt: t0 },
      taskDetails: { id: `${convId}/task-cancel`, summary: 'Long command', progress: '' },
    },
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
      status: 'CORTEX_STEP_STATUS_DONE',
      metadata: { createdAt: t1 },
      systemMessage: {
        message: `Task id "${convId}/task-cancel" was canceled with result:\nTool execution was canceled`,
      },
    },
  ]
  assert.deepEqual(collectActiveBackgroundTasks(cancelSteps), [])
  const cancelTurns = buildTurnsFromHubSteps(threadId, cancelSteps)
  assert.equal(cancelTurns[0].items.find(item => item.id === `${threadId}:ls-tool:1`)?.status, 'interrupted')
})

test('antigravity catalog exposes only live unresolved SQLite background tasks from current Hub session', async t => {
  const { DatabaseSync } = require('node:sqlite')
  const { utimesSync } = require('node:fs')
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-sqlite-bgtask-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const convId = 'd0000007-0000-4000-8000-000000000007'
  const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)

  const hubStartSec = Math.floor(Date.now() / 1000) - 60
  const hubFile = join(daemonDir, 'hub_55706.json')
  writeFileSync(hubFile, JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token', subclientType: 'hub',
  }))
  utimesSync(hubFile, hubStartSec, hubStartSec)

  const varint = (value) => {
    const bytes = []
    while (value > 127) { bytes.push((value & 127) | 128); value = Math.floor(value / 128) }
    bytes.push(value)
    return Buffer.from(bytes)
  }
  const pbVarint = (field, value) => Buffer.concat([varint(field << 3), varint(value)])
  const pbBytes = (field, data) => Buffer.concat([varint((field << 3) | 2), varint(data.length), data])
  const taskDetails = (id, summary) => Buffer.concat([
    pbBytes(1, Buffer.from(id)),
    pbBytes(7, Buffer.from(summary)),
  ])
  const stepMeta = (sec) => pbBytes(1, pbVarint(1, sec))
  const sysMsg = (text) => pbBytes(114, pbBytes(1, Buffer.from(text)))

  const convDbPath = join(home, 'conversations', `${convId}.db`)
  rmSync(convDbPath, { force: true })
  const db = new DatabaseSync(convDbPath)
  db.exec(`CREATE TABLE steps (
    idx INTEGER PRIMARY KEY,
    step_type INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 0,
    metadata BLOB,
    task_details BLOB,
    step_payload BLOB
  );
  CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);`)
  // Stale task started before the current Hub session (must be excluded)
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(
    1, 132, 6, stepMeta(hubStartSec - 120), taskDetails(`${convId}/task-stale`, 'Stale task'), null,
  )
  // Resolved task started after Hub start (must be excluded)
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(
    2, 132, 6, stepMeta(hubStartSec + 5), taskDetails(`${convId}/task-done`, 'Finished task'), null,
  )
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(
    3, 101, 3, stepMeta(hubStartSec + 10), null,
    sysMsg(`Task id "${convId}/task-done" finished with result:\nCommand exited with code 0.`),
  )
  // A previous invocation of the same ID finished before this one started.
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(
    0, 101, 3, stepMeta(hubStartSec - 130), null,
    sysMsg(`Task id "${convId}/task-live" finished with result: old`),
  )
  // Live unresolved task started after Hub start (must appear)
  db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(
    4, 132, 6, stepMeta(hubStartSec + 15), taskDetails(`${convId}/task-live`, 'Active build'), null,
  )
  for (const [idx, status] of [[5, 6], [6, 3]]) {
    db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, ?)').run(
      idx, 132, status, stepMeta(hubStartSec + 16), taskDetails(`${convId}/task-ended`, 'Already done'), null,
    )
  }
  db.close()

  const steps = []
  const { requestImpl } = createMockHubRequest((call) => {
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetCascadeTrajectorySteps') return { body: { steps } }
    return { body: {} }
  })

  const bridge = await loadAntigravityConversations(stateDir, {
    home,
    configuredBinary: binary,
    launch: () => { throw Error('unexpected launch') },
    hubDaemonDirs: [daemonDir],
    hubRequestImpl: requestImpl,
    hubPidAlive: pid => pid === process.pid,
  })
  t.after(() => bridge.close())

  const { threads } = await bridge.catalog()
  const thread = threads.find(item => item.id === `antigravity:${convId}`)
  assert.ok(thread)
  assert.deepEqual(thread.pendingBackgroundTasks, [
    { taskId: `${convId}/task-live`, kind: 'background_task', description: 'Active build' },
  ])

  // The Hub has seen completion before the SQLite writer flushes the row.
  steps.push({
    type: 'SYSTEM_MESSAGE', status: 'DONE',
    systemMessage: { message: `Task id "${convId}/task-live" finished with result: done` },
  })
  const detail = await bridge.detail(thread.id)
  assert.deepEqual(detail.projection.thread.pendingBackgroundTasks, [])
  assert.deepEqual((await bridge.catalog()).threads.find(t => t.id === thread.id).pendingBackgroundTasks, [])
})

test('antigravity hub extends delivery wait while cascade is actively running', async t => {
  const { loadAntigravityConversations } = await import('../bridge/antigravity-conversations.mjs')
  const root = mkdtempSync(join(tmpdir(), 'mc-agy-hub-delivery-busy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const convId = 'd0000008-0000-4000-8000-000000000008'
  const threadId = `antigravity:${convId}`
  const { home, daemonDir, stateDir, binary } = setupDesktopConversation(root, convId)
  writeFileSync(join(daemonDir, 'hub_55706.json'), JSON.stringify({
    pid: process.pid, httpPort: 55706, csrfToken: 'live-token', subclientType: 'hub',
  }))

  let sentAt = 0
  let delivered = false
  let trajStatus = 'CASCADE_RUN_STATUS_IDLE'
  const { requestImpl } = createMockHubRequest((call) => {
    if (call.method === 'GetWorkspaceInfos') return { body: { workspaceInfos: [] } }
    if (call.method === 'GetConversationMetadata') return { body: { numSteps: 0 } }
    if (call.method === 'SendUserCascadeMessage') {
      sentAt = Date.now()
      trajStatus = 'CASCADE_RUN_STATUS_RUNNING'
      return { body: {} }
    }
    if (call.method === 'GetCascadeTrajectorySteps') {
      if (sentAt > 0 && Date.now() - sentAt >= 90) {
        delivered = true
        trajStatus = 'CASCADE_RUN_STATUS_IDLE'
        const at = new Date().toISOString()
        return {
          body: {
            steps: [
              {
                type: 'CORTEX_STEP_TYPE_USER_INPUT',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: { createdAt: at },
                userInput: { items: [{ text: 'Follow up' }] },
              },
              {
                type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
                status: 'CORTEX_STEP_STATUS_DONE',
                metadata: { createdAt: at, completedAt: at },
                plannerResponse: { response: 'Handled after wakeup.' },
              },
            ],
          },
        }
      }
      return { body: { steps: [] } }
    }
    if (call.method === 'GetAllCascadeTrajectories') {
      return { body: { trajectorySummaries: { [convId]: { status: trajStatus } } } }
    }
    return { body: {} }
  })

  const bridge = await loadAntigravityConversations(stateDir, {
    home,
    configuredBinary: binary,
    launch: () => { throw Error('ACP should not be spawned') },
    hubDaemonDirs: [daemonDir],
    hubRequestImpl: requestImpl,
    hubPidAlive: pid => pid === process.pid,
    hubPollIntervalMs: 15,
    hubDeliveryTimeoutMs: 50,
    hubTurnIdleTimeoutMs: 2_000,
  })
  t.after(() => bridge.close())

  await bridge.prompt(threadId, 'd8888888-8888-4888-8888-888888888888', 'Follow up')
  let detail
  for (let i = 0; i < 80; i++) {
    detail = await bridge.detail(threadId)
    if (detail.projection.thread.status !== 'running') break
    await new Promise(r => setTimeout(r, 15))
  }
  assert.equal(delivered, true)
  assert.equal(detail.projection.thread.status, 'completed')
  assert.ok(detail.projection.turnItems.some(item => item.text === 'Handled after wakeup.'))
})

test('a pending or failed kill does not resolve a Hub task or change its tool status', async () => {
  const { buildTurnsFromHubSteps, collectActiveBackgroundTasks } = await import('../bridge/antigravity-hub.mjs')
  const run = { type: 'RUN_COMMAND', status: 'RUNNING', taskDetails: { id: 'task-123' } }
  for (const status of ['PENDING', 'RUNNING', 'FAILED', 'CANCELED', 'DONE']) {
    const steps = [run, { type: 'GENERIC', status, generic: { args: { Action: 'kill', TaskId: 'task-123' } } }]
    const resolved = status === 'DONE'
    assert.equal(collectActiveBackgroundTasks(steps).length, resolved ? 0 : 1, status)
    const turn = buildTurnsFromHubSteps('chat', steps)[0]
    assert.equal(turn.items[0].status, resolved ? 'interrupted' : 'inProgress', status)
  }
})

test('an updated background step settles the earlier tool and never completes a running foreground turn', async () => {
  const { buildTurnsFromHubSteps, collectActiveBackgroundTasks } = await import('../bridge/antigravity-hub.mjs')
  const task = { type: 'RUN_COMMAND', taskDetails: { id: 'task-124' } }
  const steps = [
    { type: 'PLANNER_RESPONSE', status: 'GENERATING', plannerResponse: { response: 'working' } },
    { ...task, status: 'RUNNING' }, { ...task, status: 'DONE' },
  ]
  assert.deepEqual(collectActiveBackgroundTasks(steps), [])
  const [turn] = buildTurnsFromHubSteps('chat', steps)
  assert.equal(turn.items[1].status, 'completed')
  assert.equal(turn.status, 'inProgress')
  assert.equal(turn.completedAt, null)
})

test('Hub pairs each invocation with its child and reads the addressed assignment only', async () => {
  const { buildTurnsFromHubSteps } = await import('../bridge/antigravity-hub.mjs')
  const invoke = {
    type: 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT', status: 'CORTEX_STEP_STATUS_DONE',
    invokeSubagent: {
      subagents: [{ role: 'UI', initialPrompt: 'Check UI' }, { role: 'Engine', initialPrompt: 'Check code' }],
      results: [{ conversationId: 'first' }, { conversationId: 'second' }],
    },
  }
  const [turn] = buildTurnsFromHubSteps('antigravity:parent', [invoke])
  assert.deepEqual(turn.items.map(item => [item.title, item.prompt, item.childConversationId]), [
    ['UI', 'Check UI', 'first'], ['Engine', 'Check code', 'second'],
  ])
  assert.notEqual(turn.items[0].id, turn.items[1].id)
  const assignment = {
    type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE',
    systemMessage: { eventType: 'agent_message', message: 'Hidden wrapper',
      agentMessage: { recipient: 'second', content: 'Check code' } },
  }
  const [child] = buildTurnsFromHubSteps('antigravity:second', [assignment])
  assert.equal(child.items[0].type, 'userMessage')
  assert.equal(child.items[0].content[0].text, 'Check code')
  assert.equal(JSON.stringify(buildTurnsFromHubSteps('antigravity:first', [assignment])).includes('Check code'), false)
})
