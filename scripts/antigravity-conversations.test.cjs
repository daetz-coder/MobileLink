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
  const { loadAntigravityConversations } = await import('./antigravity-conversations.mjs')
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
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }],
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

    assert.deepEqual(approval, { outcome: { outcome: 'selected', optionId: 'allow' } })
    const settled = await bridge.detail(threadId)
    assert.equal(settled.projection.thread.pendingRuntimeRequest, null)
    assert.equal(settled.projection.thread.status, 'completed')
    assert.ok(calls[0].args.includes('acp'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('an ACP turn that finished stays completed when the CLI exits by signal', async () => {
  const { loadAntigravityConversations } = await import('./antigravity-conversations.mjs')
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

test('a failed resume reports the turn instead of silently starting a new conversation', async () => {
  const { loadAntigravityConversations } = await import('./antigravity-conversations.mjs')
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
  const { loadAntigravityConversations } = await import('./antigravity-conversations.mjs')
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
  const { loadAntigravityConversations } = await import('./antigravity-conversations.mjs')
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
