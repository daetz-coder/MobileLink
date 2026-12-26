const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdirSync, mkdtempSync, rmSync } = require('node:fs')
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

test('a Gemini state write failure holds only the affected queue', async t => {
  const calls = []
  let finish
  const { engine, dir, id } = await setup(t, async (command, input, emit) => {
    if (command !== 'send') return {}
    calls.push(input.text)
    emit({ type: 'binding', desktopId: input.text })
    if (input.text === 'first') await new Promise(resolve => { finish = resolve })
    return { markdown: 'ok' }
  })
  const other = await engine.create(dir, randomUUID())
  await engine.prompt(id, randomUUID(), 'first')
  await engine.prompt(id, randomUUID(), 'held')
  await engine.prompt(other, randomUUID(), 'other')
  const blockedWrite = join(dir, 'gemini', 'sessions', id.slice('gemini:'.length) + '.json.tmp')
  mkdirSync(blockedWrite)
  finish()
  await tick()
  assert.deepEqual(calls, ['first', 'other'])
  assert.equal((await engine.detail(id)).projection.thread.queuedMessageCount, 1)
  rmSync(blockedWrite, { recursive: true })
  await engine.dispatch({ type: 'queue.resume', threadId: id })
  await tick()
  assert.deepEqual(calls, ['first', 'other', 'held'])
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

test('Gemini syncHistory merges newly added desktop turns without duplicating existing history', async t => {
  const { Hono } = await import('hono')
  const { installThreadRoutes } = await import('../bridge/native-host/thread-routes.mjs')
  const desktopId = 'sidebar.conversation.c_sync'
  let desktopTurns = [{ text: 'q1', answer: 'a1' }]
  const { engine, dir } = await setup(t, async command => {
    if (command === 'list') return { chats: [{ id: desktopId, title: 'Sync Chat' }], model: 'Gemini 2.5 Pro', usage: { session: 25, weekly: 40 } }
    if (command === 'history') return { desktopId, turns: desktopTurns, partial: true }
    throw Error('unexpected ' + command)
  })
  const id = await engine.create(dir, randomUUID(), { desktopId })
  desktopTurns = [
    { text: 'q1', answer: 'a1' },
    { text: 'q2 from mac', answer: 'a2 from mac' },
  ]
  const app = new Hono()
  installThreadRoutes(app, {
    gemini: engine, openDesktop: () => ({ close() {} }),
    readCatalog: async () => ({ projects: [] }),
  })
  const res = await app.request(`/api/mobilecodex/threads/${encodeURIComponent(id)}/gemini-sync`, { method: 'POST' })
  assert.equal(res.status, 200)
  const body = await res.json()
  assert.equal(body.synced, 1)
  assert.equal(body.total, 2)
  const detail = await engine.detail(id)
  assert.equal(detail.projection.runs.length, 2)
  assert.match(JSON.stringify(detail.projection), /a2 from mac/)
  const second = await engine.syncHistory(id)
  assert.equal(second.synced, 0)
  assert.equal(second.total, 2)
})

test('Gemini supports model selection, promote-to-steer, attachments and usage limits', async t => {
  const { geminiLimits } = await import('../bridge/usage-accounts.mjs')
  const calls = []
  const { engine, id } = await setup(t, async (command, input, emit, signal) => {
    if (command === 'list') {
      return { chats: [], model: 'Gemini 2.5 Pro', models: ['Gemini 2.5 Pro', 'Gemini 2.5 Flash'], usage: { session: 35, weekly: 60 } }
    }
    calls.push(input)
    emit({ type: 'binding', desktopId: 'sidebar.conversation.c_feat' })
    emit({ type: 'submitted' })
    if (input.text.startsWith('slow')) {
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('interrupted'))))
    }
    return { markdown: 'reply:' + input.text }
  })
  const info = await engine.desktopInfo()
  assert.equal(info.model, 'Gemini 2.5 Pro')
  assert.ok(engine.providerInfo().models.some(m => m.slug === 'Gemini 2.5 Flash'))
  await engine.dispatch({
    type: 'thread.model-selection.set',
    threadId: id,
    modelSelection: { instanceId: 'gemini', model: 'Gemini 2.5 Flash' },
  })
  const limits = geminiLimits(await engine.usageReport())
  assert.equal(limits.length, 2)
  assert.equal(limits[0].usedPercent, 35)
  assert.equal(limits[1].usedPercent, 60)

  await engine.dispatch(
    { type: 'message.dispatch', threadId: id, messageId: randomUUID(), text: 'slow task' },
    { files: [{ name: 'a.txt', path: '/tmp/a.txt' }], images: [{ path: '/tmp/img.png' }] },
  )
  await engine.dispatch({ type: 'message.dispatch', threadId: id, messageId: randomUUID(), text: 'urgent' })
  const detailBefore = await engine.detail(id)
  const queuedRun = detailBefore.projection.runs.find(r => r.status === 'queued')
  assert.ok(queuedRun)
  await engine.dispatch({
    type: 'queued-message.promote-to-steer',
    threadId: id,
    queuedRunId: queuedRun.id,
    targetRunId: detailBefore.projection.thread.activeRunId,
  })
  await tick()
  await tick()
  assert.equal(calls.length, 2)
  assert.equal(calls[0].model, 'Gemini 2.5 Flash')
  assert.match(calls[0].text, /Attached image: \/tmp\/img\.png/)
  assert.equal(calls[1].text, 'urgent')
  assert.equal(calls[1].model, 'Gemini 2.5 Flash')
})

test('Gemini projects live thinking and plan steps, then settles them', async t => {
  let release
  const { engine, id } = await setup(t, async (_, input, emit) => {
    emit({ type: 'binding', desktopId: 'sidebar.conversation.c_status' })
    emit({ type: 'submitted' })
    emit({ type: 'status', summary: '正在深入思考', steps: ['查找资源文件', '查看重构路线'] })
    await new Promise(resolve => { release = resolve })
    emit({ type: 'status', summary: '完成了重构评估。', steps: [] })
    return { markdown: 'done' }
  })
  await engine.prompt(id, randomUUID(), 'how far is the refactor')
  const live = await engine.detail(id)
  const reasoning = live.projection.turnItems.find(item => item.type === 'reasoning')
  assert.equal(reasoning?.text, '正在深入思考')
  assert.equal(reasoning?.status, 'running')
  const tools = live.projection.turnItems.filter(item => item.type === 'dynamic_tool')
  assert.deepEqual(tools.map(item => item.toolName), ['查找资源文件', '查看重构路线'])
  assert.ok(tools.every(item => item.status === 'running'))

  release()
  await tick()
  const settled = await engine.detail(id)
  const finalReasoning = settled.projection.turnItems.find(item => item.type === 'reasoning')
  assert.equal(finalReasoning?.text, '完成了重构评估。')
  assert.equal(finalReasoning?.status, 'completed')
  const settledTools = settled.projection.turnItems.filter(item => item.type === 'dynamic_tool')
  assert.deepEqual(settledTools.map(item => item.toolName), ['查找资源文件', '查看重构路线'])
  assert.ok(settledTools.every(item => item.status === 'completed'))
  assert.equal(settled.projection.thread.status, 'completed')
})

test('Gemini surfaces desktop approval dialogs and forwards mobile responses', async t => {
  const controlMessages = []
  let releaseTurn
  const { engine, id } = await setup(t, async (_, input, emit) => {
    emit({ type: 'binding', desktopId: 'sidebar.conversation.c_approval' })
    emit({ type: 'submitted' })
    const control = {
      write(payload) {
        controlMessages.push(payload)
        if (payload.type === 'approval_response') {
          emit({ type: 'approval_resolved', requestId: payload.requestId })
          releaseTurn?.()
        }
      },
    }
    emit({
      type: 'approval',
      requestId: 'req-dialog-1',
      title: '允许 Gemini 运行命令？',
      detail: 'git status',
      buttons: ['拒绝', '允许'],
    }, control)
    await new Promise(resolve => { releaseTurn = resolve })
    return { markdown: 'approved and done' }
  })
  await engine.prompt(id, randomUUID(), 'run command')
  const catalogPending = (await engine.catalog()).threads[0].pendingRuntimeRequest
  assert.equal(catalogPending?.id, 'req-dialog-1')
  const detailPending = (await engine.detail(id)).projection.runtimeRequests
  assert.equal(detailPending?.length, 1)
  assert.equal(detailPending[0].id, 'req-dialog-1')

  await engine.dispatch({
    type: 'runtime-request.respond',
    threadId: id,
    requestId: 'req-dialog-1',
    decision: 'accept',
  })
  await tick()
  assert.deepEqual(controlMessages, [
    { type: 'approval_response', requestId: 'req-dialog-1', decision: 'allow' },
  ])
  assert.equal((await engine.catalog()).threads[0].pendingRuntimeRequest, null)
  const finalDetail = await engine.detail(id)
  assert.equal(finalDetail.projection.thread.status, 'completed')
  assert.match(JSON.stringify(finalDetail.projection), /approved and done/)
})

test('Gemini syncSidebarWorkspaces syncs folder-matched chats in order, discards unattached, and caches scans', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-sync-test-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const scannedBatches = []
  const historyCalls = []
  const chats = [
    { id: 'sidebar.conversation.c_1', title: 'MobileCodex 规划' },
    { id: 'sidebar.conversation.c_2', title: '闲聊未挂目录' },
    { id: 'sidebar.conversation.c_3', title: '未知目录对话' },
    { id: 'sidebar.conversation.c_4', title: 'OtherApp 设计' },
  ]
  const workspaces = {
    'sidebar.conversation.c_1': 'MobileCodex',
    'sidebar.conversation.c_2': '',
    'sidebar.conversation.c_3': 'UnregisteredRepo',
    'sidebar.conversation.c_4': 'OtherApp',
  }
  const engine = await loadGeminiConversations(dir, {
    async run(command, input, onEvent) {
      if (command === 'list') {
        return {
          chats,
          selected: 'sidebar.conversation.c_1',
          workspace: 'MobileCodex',
          busy: false,
        }
      }
      if (command === 'scan') {
        scannedBatches.push(input.desktopIds)
        for (const id of input.desktopIds) {
          const chat = chats.find(c => c.id === id)
          onEvent({ type: 'chat', id, title: chat?.title ?? '', workspace: workspaces[id] ?? '' })
        }
        return { type: 'scan', scanned: input.desktopIds.length }
      }
      if (command === 'history') {
        historyCalls.push(input.desktopId)
        return {
          type: 'history',
          desktopId: input.desktopId,
          workspace: workspaces[input.desktopId] ?? '',
          turns: [{ text: 'hello from mac', answer: 'hi from gemini' }],
          partial: true,
        }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  const roots = ['/work/MobileCodex', '/work/OtherApp']
  // Default sync is passive: never clicks sidebar items, only records the currently open chat from list
  await engine.syncSidebarWorkspaces(roots)
  assert.deepEqual(scannedBatches, [])
  assert.equal((await engine.catalog()).threads.length, 1)

  // Explicit scan visits unseen chats (c_2, c_3, c_4) and caches them
  await engine.syncSidebarWorkspaces(roots, { force: true, scan: true })
  assert.deepEqual(scannedBatches, [
    ['sidebar.conversation.c_2', 'sidebar.conversation.c_3', 'sidebar.conversation.c_4'],
  ])

  const { threads } = await engine.catalog()
  assert.equal(threads.length, 2)
  assert.equal(threads[0].title, 'MobileCodex 规划')
  assert.equal(threads[1].title, 'OtherApp 设计')
  assert.equal(await engine.workspaceForThread(threads[0].id), '/work/MobileCodex')
  assert.equal(await engine.workspaceForThread(threads[1].id), '/work/OtherApp')

  // Second forced scan should not re-scan cached empty/unmatched chats
  await engine.syncSidebarWorkspaces(roots, { force: true, scan: true })
  assert.equal(scannedBatches.length, 1)

  // Opening detail on a newly synced thread auto-fetches history
  await engine.detail(threads[0].id)
  await tick()
  assert.deepEqual(historyCalls, ['sidebar.conversation.c_1'])
  const populated = await engine.detail(threads[0].id)
  assert.match(JSON.stringify(populated.projection), /hello from mac/)
  assert.match(JSON.stringify(populated.projection), /hi from gemini/)
})

test('Gemini exposes runtime modes and sends full-access to the desktop helper', async t => {
  const calls = []
  const { engine, id } = await setup(t, async (command, input, emit) => {
    if (command === 'list') return { chats: [], model: 'Neon' }
    calls.push(input)
    emit({ type: 'binding', desktopId: 'sidebar.conversation.c_mode' })
    emit({ type: 'submitted' })
    return { markdown: 'ok' }
  })
  const models = engine.providerInfo().models
  assert.ok(models.length > 0)
  assert.ok(models.every(model =>
    model.supportedRuntimeModes.includes('approval-required') &&
    model.supportedRuntimeModes.includes('full-access')))
  const { threads } = await engine.catalog()
  assert.equal(threads[0].runtimeMode, 'approval-required')
  await engine.dispatch({ type: 'thread.runtime-mode.set', threadId: id, runtimeMode: 'full-access' })
  assert.equal((await engine.catalog()).threads[0].runtimeMode, 'full-access')
  await assert.rejects(
    engine.dispatch({ type: 'thread.runtime-mode.set', threadId: id, runtimeMode: 'auto' }),
    /unavailable/,
  )
  await engine.prompt(id, randomUUID(), 'run it')
  await tick()
  assert.equal(calls[0].mode, 'full-access')
})

test('Gemini refreshes bound desktop threads for turns started on the Mac', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-new-turn-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const desktopId = 'sidebar.conversation.c_new_turn'
  let turns = [{ text: 'q1', answer: 'a1', status: 'completed' }]
  const historyInputs = []
  const run = async (command, input) => {
    if (command === 'list') {
      return { chats: [{ id: desktopId, title: 'Mac side' }], selected: desktopId, workspace: 'MobileCodex', busy: false }
    }
    if (command === 'history') {
      historyInputs.push(input)
      return { type: 'history', desktopId, workspace: 'MobileCodex', busy: true, partial: true, turns }
    }
    throw Error(`unexpected command: ${command}`)
  }
  const engine = await loadGeminiConversations(dir, { run })
  closeEngine = () => engine.close()
  const id = await engine.create(dir, randomUUID(), { desktopId })
  assert.equal((await engine.detail(id)).projection.runs.length, 1)

  // A turn started on the Mac after the import must be picked up by plain detail reads.
  turns = [
    ...turns,
    { text: 'q2 from mac', answer: '', status: 'inProgress', summary: '正在深入思考', steps: ['分析截图', '修复同步'] },
  ]
  const reopened = await loadGeminiConversations(dir, { run })
  t.after(() => reopened.close())
  await reopened.detail(id)
  await tick()
  await tick()
  const detail = await reopened.detail(id)
  assert.equal(detail.projection.runs.length, 2)
  assert.equal(detail.projection.runs.at(-1).status, 'running')
  assert.match(JSON.stringify(detail.projection), /正在深入思考/)
  assert.match(JSON.stringify(detail.projection), /修复同步/)
  // Background refreshes must not switch the Mac's current conversation.
  assert.equal(historyInputs.at(-1).onlyIfSelected, '1')

  // Even an unresolved in-progress turn never switches the Mac's chat automatically.
  const third = await loadGeminiConversations(dir, { run })
  t.after(() => third.close())
  await third.detail(id)
  await tick()
  await tick()
  assert.equal(historyInputs.at(-1).onlyIfSelected, '1')
})


test('Gemini keeps an imported live turn running after an earlier phone job', async t => {
  const desktopId = 'sidebar.conversation.c_mixed'
  let turns = [{ text: 'mac q', answer: '', status: 'inProgress', summary: '正在深入思考' }]
  const { engine, id } = await setup(t, async (command, input, emit) => {
    if (command === 'list') return { chats: [{ id: desktopId, title: 'Mixed' }], selected: desktopId, workspace: 'MobileCodex' }
    if (command === 'history') return { desktopId, turns, partial: true, busy: true, workspace: 'MobileCodex' }
    emit({ type: 'binding', desktopId })
    emit({ type: 'submitted' })
    return { markdown: 'phone reply' }
  })
  await engine.prompt(id, randomUUID(), 'phone q')
  await tick()
  assert.equal((await engine.detail(id)).projection.thread.status, 'completed')

  await engine.syncHistory(id)
  const detail = await engine.detail(id)
  assert.equal(detail.projection.runs.at(-1).status, 'running')
  assert.equal(detail.projection.thread.status, 'running')
  assert.match(JSON.stringify(detail.projection), /正在深入思考/)
})

test('Gemini syncHistory imports in-progress desktop thinking turns and retries auto-sync after transient failure', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-live-sync-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  let phase = 'fail'
  const engine = await loadGeminiConversations(dir, {
    async run(command) {
      if (command === 'list') {
        return {
          chats: [{ id: 'sidebar.conversation.c_live', title: '项目问题现状评估' }],
          selected: 'sidebar.conversation.c_live',
          workspace: 'sneeze-squad',
          busy: false,
        }
      }
      if (command === 'history') {
        if (phase === 'fail') throw Error('Gemini 正在生成其他对话，暂不切换读取历史')
        if (phase === 'thinking') {
          return {
            type: 'history',
            desktopId: 'sidebar.conversation.c_live',
            workspace: 'sneeze-squad',
            busy: true,
            partial: true,
            turns: [{
              text: '抽离 level_loader.gd',
              answer: '',
              status: 'inProgress',
              summary: '正在深入思考',
              steps: ['补读 _load_ldtk_level 缺失片段', '提取游戏关卡加载器到新脚本中'],
            }],
          }
        }
        return {
          type: 'history',
          desktopId: 'sidebar.conversation.c_live',
          workspace: 'sneeze-squad',
          busy: false,
          partial: true,
          turns: [{
            text: '抽离 level_loader.gd',
            answer: '已完成抽离并验证通过。',
            status: 'completed',
            summary: '完成了关卡加载器重构',
            steps: ['补读 _load_ldtk_level 缺失片段', '提取游戏关卡加载器到新脚本中'],
          }],
        }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  await engine.syncSidebarWorkspaces(['/work/sneeze-squad'])
  const { threads } = await engine.catalog()
  assert.equal(threads.length, 1)
  const threadId = threads[0].id

  // First detail() triggers auto-sync which fails transiently; must NOT permanently block retries.
  await engine.detail(threadId)
  await tick()
  assert.equal((await engine.detail(threadId)).projection.runs.length, 0)
  await tick()

  // Retry succeeds with an in-progress thinking turn (no copy-button / no final answer yet).
  phase = 'thinking'
  await engine.detail(threadId)
  await tick()
  const thinkingDetail = await engine.detail(threadId)
  assert.equal(thinkingDetail.projection.runs.length, 1)
  assert.equal(thinkingDetail.projection.runs[0].status, 'running')
  const reasoning = thinkingDetail.projection.turnItems.find(item => item.type === 'reasoning')
  assert.equal(reasoning?.text, '正在深入思考')
  const steps = thinkingDetail.projection.turnItems.filter(item => item.type === 'dynamic_tool')
  assert.deepEqual(steps.map(item => item.toolName), ['补读 _load_ldtk_level 缺失片段', '提取游戏关卡加载器到新脚本中'])
  assert.equal(thinkingDetail.projection.thread.status, 'running')

  // Once Mac finishes, syncHistory updates the same turn in-place without duplicating it.
  phase = 'done'
  const synced = await engine.syncHistory(threadId)
  assert.equal(synced.synced, 1)
  assert.equal(synced.total, 1)
  const doneDetail = await engine.detail(threadId)
  assert.equal(doneDetail.projection.runs.length, 1)
  assert.equal(doneDetail.projection.runs[0].status, 'completed')
  assert.equal(doneDetail.projection.thread.status, 'idle')
  assert.match(JSON.stringify(doneDetail.projection), /已完成抽离并验证通过/)
})

test('Gemini tracks desktop-initiated running state and auto-syncs history on completion', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-desktop-run-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  let running = true
  let historyCalls = 0
  const engine = await loadGeminiConversations(dir, {
    async run(command) {
      if (command === 'list') {
        return {
          chats: [{ id: 'sidebar.conversation.c_mac_run', title: 'Mac 端任务', running }],
          selected: 'sidebar.conversation.c_mac_run',
          workspace: 'sneeze-squad',
          busy: running,
        }
      }
      if (command === 'history') {
        historyCalls++
        return {
          type: 'history',
          desktopId: 'sidebar.conversation.c_mac_run',
          workspace: 'sneeze-squad',
          turns: running
            ? [{ text: 'Mac 发起的问题', answer: '', summary: '正在分析', status: 'inProgress' }]
            : [{ text: 'Mac 发起的问题', answer: 'Mac 已完成的回答' }],
          partial: true,
        }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  const roots = ['/work/sneeze-squad']
  await engine.syncSidebarWorkspaces(roots, { force: true })

  const runningCatalog = await engine.catalog()
  assert.equal(runningCatalog.threads.length, 1)
  assert.equal(runningCatalog.threads[0].status, 'running')
  assert.ok(runningCatalog.threads[0].activeRunId)

  // Transition to completed on Mac -> next syncSidebarWorkspaces marks idle/completed and pulls final turn
  running = false
  await engine.syncSidebarWorkspaces(roots, { force: true })
  assert.ok(historyCalls >= 1)

  const doneCatalog = await engine.catalog()
  assert.equal(doneCatalog.threads[0].status, 'idle')
  const doneDetail = await engine.detail(doneCatalog.threads[0].id)
  assert.match(JSON.stringify(doneDetail.projection), /Mac 已完成的回答/)
})

test('Gemini does not hold phone queue during delegated desktop runs and auto-dispatches on completion', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-delegated-queue-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const desktopId = 'sidebar.conversation.c_delegated'
  let desktopBusy = true
  const sent = []
  const engine = await loadGeminiConversations(dir, {
    async run(command, input, emit) {
      if (command === 'list') {
        return {
          chats: [{ id: desktopId, title: '审查任务', running: desktopBusy }],
          selected: desktopId,
          workspace: 'MobileCodex',
          busy: desktopBusy,
        }
      }
      if (command === 'history') {
        return { type: 'history', desktopId, workspace: 'MobileCodex', turns: [{ text: 'mac q', answer: 'mac a' }], partial: true }
      }
      if (command === 'send') {
        sent.push(input.text)
        emit({ type: 'binding', desktopId })
        emit({ type: 'submitted' })
        return { markdown: 'sent reply' }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  await engine.syncSidebarWorkspaces(['/work/MobileCodex'], { force: true })
  const threadId = (await engine.catalog()).threads[0].id
  await engine.desktopInfo()

  await engine.prompt(threadId, randomUUID(), 'follow-up from phone')
  await tick()
  assert.deepEqual(sent, [])
  const queuedDetail = await engine.detail(threadId)
  const queuedRun = queuedDetail.projection.runs.find(r => r.status === 'queued')
  assert.ok(queuedRun)
  assert.notEqual(queuedRun.queueHeld, true)

  desktopBusy = false
  await engine.desktopInfo()
  await tick()
  await tick()
  assert.deepEqual(sent, ['follow-up from phone'])
  const finalDetail = await engine.detail(threadId)
  assert.equal(finalDetail.projection.thread.queuedMessageCount, 0)
  assert.match(JSON.stringify(finalDetail.projection), /sent reply/)
})

test('Gemini preempts in-flight background history on send and coalesces concurrent list calls', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-preempt-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const desktopId = 'sidebar.conversation.c_preempt'
  let listCalls = 0
  let historyAborted = false
  const sent = []
  let releaseList
  const engine = await loadGeminiConversations(dir, {
    async run(command, input, emit, signal) {
      if (command === 'list') {
        listCalls++
        if (listCalls === 1) {
          return { chats: [{ id: desktopId, title: 'Preempt Chat' }], selected: desktopId, workspace: 'MobileCodex', busy: false }
        }
        await new Promise(resolve => { releaseList = resolve })
        return { chats: [{ id: desktopId, title: 'Preempt Chat' }], selected: desktopId, workspace: 'MobileCodex', busy: false }
      }
      if (command === 'history') {
        if (input.onlyIfSelected === '1') {
          await new Promise((_, reject) => {
            signal?.addEventListener('abort', () => {
              historyAborted = true
              reject(Error('Gemini 已中断'))
            }, { once: true })
          })
        }
        return { type: 'history', desktopId, workspace: 'MobileCodex', turns: [{ text: 'q0', answer: 'a0' }], partial: true }
      }
      if (command === 'send') {
        sent.push(input.text)
        emit({ type: 'binding', desktopId })
        emit({ type: 'submitted' })
        return { markdown: 'fast reply' }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  const id = await engine.create(dir, randomUUID(), { desktopId })
  const p1 = engine.desktopInfo()
  const p2 = engine.desktopInfo()
  releaseList()
  await Promise.all([p1, p2])
  assert.equal(listCalls, 2)

  const bgHistory = engine.syncHistory(id, { onlyIfSelected: true }).catch(() => null)
  await engine.prompt(id, randomUUID(), 'urgent phone msg')
  await bgHistory
  await tick()
  await tick()
  assert.equal(historyAborted, true)
  assert.deepEqual(sent, ['urgent phone msg'])
})

test('Gemini deduplicates prompt-less scrollback fragments and compacts bloated sessions on startup', async t => {
  const { writeFileSync, mkdirSync } = require('node:fs')
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-compact-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const uuid = randomUUID()
  const threadId = 'gemini:' + uuid
  const desktopId = 'sidebar.conversation.c_bloat'
  const sessionsDir = join(dir, 'gemini', 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const at = new Date().toISOString()
  const sec = Date.parse(at) / 1000
  const longAnswer = '这是一段足够长的 Gemini 桌面端历史回答内容，用于测试虚拟滚动导致的重复追加与自动瘦身逻辑。'
  const makeTurn = (idx, promptText, answerText) => ({
    id: `${threadId}:run:r${idx}`,
    startedAt: sec + idx,
    completedAt: sec + idx,
    status: 'completed',
    items: [
      { type: 'userMessage', id: `u${idx}`, content: [{ type: 'text', text: promptText }] },
      { type: 'agentMessage', id: `a${idx}`, text: answerText, streaming: false },
    ],
  })
  writeFileSync(join(sessionsDir, `${uuid}.json`), JSON.stringify({
    cwd: dir,
    createdAt: at,
    updatedAt: at,
    queue: [],
    desktopId,
    importId: desktopId,
    title: '长对话',
    partialHistory: true,
    turns: [
      makeTurn(1, '第一问', longAnswer),
      makeTurn(2, undefined, longAnswer),
      makeTurn(3, '', longAnswer.slice(0, 28)),
      makeTurn(4, '第一问', longAnswer),
      makeTurn(5, '第二问', '第二轮完整回复内容，长度也超过十六个字符以便重叠匹配。'),
      makeTurn(6, undefined, '第二轮完整回复内容，长度也超过十六个字符以便重叠匹配。'),
    ],
  }))

  const engine = await loadGeminiConversations(dir, {
    async run(command) {
      if (command === 'history') {
        return {
          type: 'history',
          desktopId,
          workspace: 'MobileCodex',
          partial: true,
          turns: [
            { text: '', answer: longAnswer.slice(0, 24) },
            { text: '第一问', answer: longAnswer },
            { text: '第二问', answer: '第二轮完整回复内容，长度也超过十六个字符以便重叠匹配。' },
          ],
        }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  const afterLoad = await engine.detail(threadId)
  assert.equal(afterLoad.projection.runs.length, 2)

  const res = await engine.syncHistory(threadId)
  assert.equal(res.synced, 0)
  assert.equal(res.total, 2)
})

test('Gemini idle prompt enters running state directly without flashing into queued list', async t => {
  let release
  const { engine, id } = await setup(t, async (command, input, emit) => {
    if (command === 'list') return { chats: [], model: 'Neon', busy: false }
    if (command === 'history') return { desktopId: input.desktopId, turns: [], partial: true }
    emit({ type: 'binding', desktopId: 'sidebar.conversation.c_direct' })
    emit({ type: 'submitted' })
    if (input.text === 'hello directly') {
      await new Promise(resolve => { release = resolve })
    }
    return { markdown: 'reply:' + input.text }
  })

  const snapshots = []
  const sub = engine.follow(id, () => {
    snapshots.push(engine.detail(id))
  })
  sub.connect()
  t.after(() => sub.stop())

  await engine.prompt(id, randomUUID(), 'hello directly')
  const details = await Promise.all(snapshots)
  assert.ok(details.length >= 1)
  for (const snap of details) {
    assert.equal(snap.projection.thread.queuedMessageCount, 0)
    assert.equal(snap.projection.runs.some(r => r.status === 'queued'), false)
  }
  const live = await engine.detail(id)
  assert.equal(live.projection.thread.status, 'running')
  assert.equal(live.projection.thread.queuedMessageCount, 0)

  // Sending a second message while running still queues normally
  await engine.prompt(id, randomUUID(), 'queued while busy')
  const busyDetail = await engine.detail(id)
  assert.equal(busyDetail.projection.thread.queuedMessageCount, 1)
  assert.equal(busyDetail.projection.runs.some(r => r.status === 'queued'), true)

  release()
  await tick()
  await tick()
  const finalDetail = await engine.detail(id)
  assert.equal(finalDetail.projection.thread.queuedMessageCount, 0)
  assert.equal(finalDetail.projection.runs.length, 2)
})

test('Gemini surfaces desktop-initiated inline approval via history and forwards mobile response via approve', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-desktop-approval-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const desktopId = 'sidebar.conversation.c_inline_approval'
  const approveCalls = []
  const sendCalls = []
  const approving = Promise.withResolvers()
  const approvalStarted = Promise.withResolvers()
  let pendingApproval = {
    fingerprint: '运行命令\nnpm test\n拒绝|允许',
    title: '运行命令',
    detail: '验证桥接层性能优化后全部单元测试通过\n命令\nnpm test\n正在等待输入',
    buttons: ['拒绝', '允许'],
  }
  const engine = await loadGeminiConversations(dir, {
    async run(command, input, emit) {
      if (command === 'list') {
        return { chats: [{ id: desktopId, title: 'Gemini 系统集成方案' }], selected: desktopId, workspace: 'MobileCodex', busy: false }
      }
      if (command === 'history') {
        return {
          type: 'history',
          desktopId,
          workspace: 'MobileCodex',
          busy: Boolean(pendingApproval),
          partial: true,
          turns: [{ text: '运行单元测试', answer: pendingApproval ? '' : '全部通过', status: pendingApproval ? 'inProgress' : 'completed' }],
          ...(pendingApproval ? { approval: pendingApproval } : {}),
        }
      }
      if (command === 'approve') {
        approveCalls.push(input)
        approvalStarted.resolve()
        await approving.promise
        pendingApproval = null
        return { type: 'approve', desktopId, decision: input.decision, title: '运行命令' }
      }
      if (command === 'send') {
        sendCalls.push(input)
        emit({ type: 'binding', desktopId: 'sidebar.conversation.unrelated' })
        return { markdown: 'sent' }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  const id = await engine.create(dir, randomUUID(), { desktopId })
  const catalogPending = (await engine.catalog()).threads[0]
  assert.equal(catalogPending.status, 'running')
  assert.ok(catalogPending.pendingRuntimeRequest?.id)
  const requestId = catalogPending.pendingRuntimeRequest.id

  const detailPending = await engine.detail(id)
  assert.equal(detailPending.projection.runtimeRequests.length, 1)
  assert.equal(detailPending.projection.runtimeRequests[0].id, requestId)
  const approvalItem = detailPending.projection.turnItems.find(item => item.type === 'approval_request')
  assert.equal(approvalItem?.prompt, '运行命令')
  assert.match(approvalItem?.reason ?? '', /npm test/)

  // Queued phone messages wait until the desktop approval is resolved.
  await engine.prompt(id, randomUUID(), 'hi')
  await tick()
  assert.equal(sendCalls.length, 0)

  // Responding from mobile forwards to the Swift helper's approve command.
  const response = engine.dispatch({
    type: 'runtime-request.respond',
    threadId: id,
    requestId,
    decision: 'accept',
  })
  await approvalStarted.promise
  const other = await engine.create(dir, randomUUID())
  try {
    await engine.prompt(other, randomUUID(), 'unrelated')
    assert.equal(sendCalls.length, 0)
    await assert.rejects(engine.syncHistory(id), /请等待当前 Gemini 任务结束/)
  } finally {
    approving.resolve()
    await response
  }
  await tick()
  assert.deepEqual(sendCalls.map(call => call.text), ['unrelated'])
  assert.deepEqual(approveCalls, [{
    desktopId,
    decision: 'allow',
    fingerprint: '运行命令\nnpm test\n拒绝|允许',
  }])
  assert.equal((await engine.catalog()).threads[0].pendingRuntimeRequest, null)

  // Subsequent history sync settles the turn cleanly without re-creating any approval.
  await engine.syncHistory(id)
  const settled = await engine.detail(id)
  assert.equal(settled.projection.runtimeRequests.length, 0)
  assert.match(JSON.stringify(settled.projection), /全部通过/)
})

test('Gemini strips U+FFFC/U+FEFF attachment placeholders across stored sessions, syncHistory, and live send', async t => {
  const { readFileSync, writeFileSync } = require('node:fs')
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'gemini-sanitize-'))
  let closeEngine
  t.after(async () => {
    await closeEngine?.()
    rmSync(dir, { recursive: true, force: true })
  })
  const uuid = randomUUID()
  const threadId = 'gemini:' + uuid
  const desktopId = 'sidebar.conversation.c_sanitize'
  const sessionsDir = join(dir, 'gemini', 'sessions')
  mkdirSync(sessionsDir, { recursive: true })
  const sessionFile = join(sessionsDir, `${uuid}.json`)
  const at = new Date().toISOString()
  const sec = Date.parse(at) / 1000
  writeFileSync(sessionFile, JSON.stringify({
    cwd: dir,
    createdAt: at,
    updatedAt: at,
    queue: [],
    desktopId,
    importId: desktopId,
    title: 'OBJ 清理测试',
    partialHistory: true,
    turns: [{
      id: `${threadId}:run:r1`,
      startedAt: sec,
      completedAt: sec,
      status: 'completed',
      items: [
        { type: 'userMessage', id: 'u1', content: [{ type: 'text', text: '旧问题\uFFFC' }] },
        { type: 'reasoning', id: 'rs1', summary: [], content: ['正在\uFFFC思考'], status: 'completed', at },
        { type: 'claudeTool', id: 'dt1', tool: '步骤\uFEFF一', arguments: {}, output: '', status: 'completed', at },
        { type: 'agentMessage', id: 'a1', text: '旧回答\uFFFC\uFFFC末尾', streaming: false },
      ],
    }],
  }))

  let allowHistory = false
  let snapshotText = ''
  let releaseSnapshot
  const snapshotSeen = new Promise(resolve => { releaseSnapshot = resolve })
  const engine = await loadGeminiConversations(dir, {
    async run(command, input, emit) {
      if (command === 'history') {
        if (!allowHistory) return { type: 'history', desktopId, skipped: true }
        return {
          type: 'history',
          desktopId,
          workspace: 'MobileCodex',
          partial: true,
          turns: [
            { text: '旧问题\uFFFC', answer: '旧回答\uFFFC末尾' },
            { text: '新问题\uFFFC', answer: '历史\uFFFC同步\uFEFF正文', summary: '总结\uFFFC', steps: ['工具\uFFFC调用'] },
          ],
        }
      }
      if (command === 'send') {
        emit({ type: 'binding', desktopId })
        emit({ type: 'submitted' })
        emit({ type: 'status', summary: '思考\uFFFC中', steps: ['读取\uFFFC文件'] })
        emit({ type: 'snapshot', text: '流式\uFFFC片段' })
        await snapshotSeen
        return { markdown: '最终\uFFFC\uFEFF回复' }
      }
      throw Error(`unexpected command: ${command}`)
    },
  })
  closeEngine = () => engine.close()

  // 1. Existing persisted session with U+FFFC / U+FEFF is auto-cleaned on startup and saved back.
  const loaded = await engine.detail(threadId)
  await tick()
  const loadedJson = JSON.stringify(loaded.projection)
  assert.doesNotMatch(loadedJson, /[\uFFFC\uFEFF]/)
  assert.match(loadedJson, /旧回答末尾/)
  assert.doesNotMatch(readFileSync(sessionFile, 'utf8'), /[\uFFFC\uFEFF]/)

  // 2. syncHistory strips U+FFFC / U+FEFF from newly imported turns and deduplicates against cleaned history.
  allowHistory = true
  const synced = await engine.syncHistory(threadId)
  assert.equal(synced.synced, 1)
  assert.equal(synced.total, 2)
  const afterSyncJson = JSON.stringify((await engine.detail(threadId)).projection)
  assert.doesNotMatch(afterSyncJson, /[\uFFFC\uFEFF]/)
  assert.match(afterSyncJson, /历史同步正文/)

  // 3. Live send strips U+FFFC / U+FEFF from status, snapshot, and final markdown.
  const sub = engine.follow(threadId, async () => {
    const snap = JSON.stringify((await engine.detail(threadId)).projection)
    if (snap.includes('流式片段')) {
      snapshotText = snap
      releaseSnapshot()
    }
  })
  sub.connect()
  t.after(() => sub.stop())

  await engine.prompt(threadId, randomUUID(), 'live test')
  await tick()
  await tick()
  const finalJson = JSON.stringify((await engine.detail(threadId)).projection)
  assert.doesNotMatch(finalJson, /[\uFFFC\uFEFF]/)
  assert.match(finalJson, /最终回复/)
  assert.match(snapshotText, /流式片段/)
  assert.doesNotMatch(snapshotText, /[\uFFFC\uFEFF]/)
})

test('Gemini Swift helper self-test covers AX cleaning, banner filtering, and hasCopy gating', t => {
  const { execFileSync } = require('node:child_process')
  const { existsSync } = require('node:fs')
  const swiftc = '/usr/bin/swiftc'
  if (!existsSync(swiftc)) { t.skip('swiftc unavailable'); return }
  const dir = mkdtempSync(join(tmpdir(), 'gemini-ax-selftest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const source = join(__dirname, '..', 'bridge', 'gemini-mac-ax.swift')
  const binary = join(dir, 'gemini-mac-ax')
  execFileSync(swiftc, [source, '-o', binary], { timeout: 120000 })
  const output = execFileSync(binary, ['self-test'], { encoding: 'utf8', timeout: 30000 })
  const line = output.trim().split('\n').pop()
  const result = JSON.parse(line)
  assert.equal(result.type, 'self-test')
  assert.equal(result.ok, true)
  assert.ok(result.checks >= 15)
})






test('locked Gemini keeps the original queue, edits and attachments across restart and unlock', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let locked = true, checks = 0
  const sent = []
  const desktopId = 'sidebar.conversation.recover'
  const { engine, id, load } = await setup(t, async (command, input, emit) => {
    if (command === 'probe') {
      checks++
      if (checks === 1) throw Error('probe unavailable')
      return { locked, trusted: true, running: true, windows: 1, displayAvailable: true }
    }
    if (command === 'history') return { desktopId, turns: [] }
    assert.equal(command, 'send')
    if (locked) throw Object.assign(Error('locked'), { code: 'GEMINI_LOCKED_BEFORE_SEND' })
    sent.push(input)
    emit({ type: 'submitted' })
    emit({ type: 'binding', desktopId })
    return { markdown: 'ok' }
  })
  const first = randomUUID()
  await engine.prompt(id, first, 'first', [{ path: '/example/image.png' }])
  await tick()
  await engine.prompt(id, first, 'first')
  await engine.prompt(id, randomUUID(), 'second')
  await engine.prompt(id, randomUUID(), 'cancel')
  const { projection } = await engine.detail(id)
  assert.equal(projection.thread.status, 'queued')
  assert.equal(projection.thread.waitingForMacUnlock, true)
  assert.deepEqual(projection.runs.map(r => r.status), ['queued','queued','queued'])
  assert.equal(projection.thread.latestRunId, projection.runs[0].id)
  await engine.dispatch({ threadId: id, type: 'queued-run.edit', runId: projection.runs[1].id, text: 'edited' })
  await engine.dispatch({ threadId: id, type: 'queued-run.cancel', runId: projection.runs[2].id })
  await engine.close()
  const next = await load()
  t.after(() => next.close())
  await tick()
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(5000)
    await tick()
    assert.equal(next.providerInfo().status, 'warning')
    assert.equal((await next.detail(id)).projection.thread.queuedMessageCount, 2)
  }
  assert.equal(checks, 2)
  locked = false
  t.mock.timers.tick(5000)
  await tick()
  assert.equal(next.providerInfo().status, 'ready')
  assert.deepEqual(sent.map(x => x.text), ['first\n\nAttached image: /example/image.png', 'edited'])
  assert.equal(sent[1].desktopId, desktopId)
  assert.equal((await next.detail(id)).projection.thread.queuedMessageCount, 0)
  await next.prompt(id, first, 'first')
  assert.equal(sent.length, 2)
})

test('Gemini probe prevents dispatch while locked, and cancellation prevents replay', async t => {
  let locked = true, sends = 0
  const { engine, id } = await setup(t, async command => {
    if (command === 'probe') return { locked, trusted: true, running: true, windows: 1, displayAvailable: true }
    sends++
    throw Error('must not send')
  })
  await engine.probe()
  assert.equal(engine.providerInfo().status, 'warning')
  await engine.prompt(id, randomUUID(), 'do not send')
  const { projection } = await engine.detail(id)
  assert.equal(projection.thread.waitingForMacUnlock, true)
  await engine.dispatch({ threadId: id, type: 'queued-run.cancel', runId: projection.runs[0].id })
  locked = false
  await engine.probe()
  assert.equal(sends, 0)
  assert.equal((await engine.catalog()).threads[0].waitingForMacUnlock, undefined)
})

test('Gemini will not replay a submitted message after a lock error', async t => {
  let sends = 0
  const { engine, id } = await setup(t, async (command, input, emit) => {
    if (command === 'probe') return { locked: false }
    sends++
    emit({ type: 'submitted' })
    throw Object.assign(Error('lost'), { code: 'GEMINI_LOCKED_BEFORE_SEND' })
  })
  await engine.prompt(id, randomUUID(), 'already sent')
  await tick()
  await engine.probe()
  const { projection } = await engine.detail(id)
  assert.equal(projection.thread.status, 'failed')
  assert.equal(projection.thread.queuedMessageCount, 0)
  assert.equal(sends, 1)
})

test('Gemini keeps separate phone requests with identical replies on reload', async t => {
  const desktopId = 'sidebar.conversation.repeat'
  const { engine, id, load } = await setup(t, async (command, input, emit) => {
    if (command === 'history') return { desktopId, turns: [{ text:'repeat', answer:'ok' }] }
    emit({ type: 'binding', desktopId })
    return { markdown: 'ok' }
  })
  for (const request of [randomUUID(), randomUUID()]) {
    await engine.prompt(id, request, 'repeat')
    await tick()
  }
  const reopened = await load()
  t.after(() => reopened.close())
  await reopened.syncHistory(id)
  assert.equal((await reopened.detail(id)).projection.runs.length, 2)
})

test('Gemini rejects a stale promotion while exposing steer for the current run', async t => {
  const finish = Promise.withResolvers()
  let stopped = false
  const { engine, id } = await setup(t, async (command, input, emit, signal) => {
    if (command === 'history') return { desktopId: input.desktopId, turns: [] }
    emit({ type:'binding', desktopId:'sidebar.conversation.queued' })
    signal.addEventListener('abort', () => { stopped = true })
    await finish.promise
    return { markdown:'ok' }
  })
  await engine.prompt(id, randomUUID(), 'current')
  await engine.prompt(id, randomUUID(), 'pending')
  const { projection } = await engine.detail(id)
  const queued = projection.runs.find(r => r.status === 'queued')
  assert.equal(queued.queueCanSteer, true)
  await assert.rejects(engine.dispatch({ type:'queued-message.promote-to-steer', threadId:id,
    queuedRunId:queued.id, targetRunId:'old' }), /turn changed/)
  assert.equal(stopped, false)
  finish.resolve()
  await tick()
})

test('Gemini retains an unanswered request until the desktop confirms the action', async () => {
  const { geminiPermissionRequests } = await import('../bridge/gemini-permissions.mjs')
  const permissions = geminiPermissionRequests('t', 'turn')
  const command = { threadId: 't', requestId: 'r', decision: 'decline' }
  permissions.observe({type:'approval', requestId:'r'}, () => {})
  const response = permissions.respond(command)
  assert.equal(permissions.summary().id, 'r')
  await assert.rejects(permissions.respond(command), /等待/)
  permissions.observe({type:'approval_error', requestId:'r', message:'click failed'})
  await assert.rejects(response, /click failed/)
  assert.equal(permissions.summary().id, 'r')
  const again = permissions.respond(command)
  permissions.observe({type:'approval_resolved', requestId:'r'})
  await again
  assert.equal(permissions.summary(), null)
})

test('Gemini does not auto-bind ambiguous folder names or reselect a completed chat', async t => {
  const desktopId = 'sidebar.conversation.a'
  let running = false, selected = desktopId
  const history = []
  const { engine, dir } = await setup(t, async (command, input) => {
    if (command === 'list') return { chats:[{ id:desktopId, title:'A', running }], selected, workspace:'demo' }
    history.push(input)
    return { desktopId, turns:[{ text:'one', answer:'done' }] }
  })
  const roots = ['/one/demo','/two/demo']
  await engine.syncSidebarWorkspaces(roots, { force:true, scan:false })
  assert.equal((await engine.catalog()).threads.length, 1) // only setup's unbound chat
  await engine.create(dir, randomUUID(), { desktopId })
  running = true
  await engine.desktopInfo()
  running = false
  selected = 'sidebar.conversation.b'
  await engine.syncSidebarWorkspaces(roots, { force:true, scan:false })
  assert.equal(history.length, 1)
  selected = desktopId
  await engine.syncSidebarWorkspaces(roots, { force:true, scan:false })
  assert.equal(history.at(-1).onlyIfSelected, '1')
})
