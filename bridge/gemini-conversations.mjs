import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { geminiDesktop } from './gemini-desktop.mjs'
import { geminiPermissionRequests } from './gemini-permissions.mjs'
import { threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'
import {
  applyRunSummary, bridgeProject, chatSeconds, chatTimestamp, chatUuid,
  conversationTurn, createBridgeSubscriptions, createBridgeThread, createSessionStore,
  dispatchBridgeCommand, paginateDetail, queuePrompt, saveBridgeRow, selectBridgeModel,
} from './chat-bridge-core.mjs'

const prefix = 'gemini:'
const driver = 'gemini'
const label = 'Gemini Desktop'
const defaultModelSlug = 'gemini-desktop'
export const isGeminiThread = id => typeof id === 'string' && id.startsWith(prefix) && chatUuid.test(id.slice(prefix.length))

function buildModels(discoveredNames) {
  const seen = new Set([defaultModelSlug])
  const entries = [{
    slug: defaultModelSlug,
    name: 'Desktop (Follow Mac)',
    isCustom: false,
    isDefault: true,
    capabilities: null,
  }]
  const configured = [
    ...(process.env.MOBILELINK_GEMINI_MODELS ?? '').split(','),
    process.env.MOBILELINK_GEMINI_MODEL ?? '',
    ...discoveredNames,
  ]
  for (const raw of configured) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    entries.push({
      slug: name,
      name,
      isCustom: false,
      isDefault: false,
      capabilities: null,
    })
  }
  return entries
}

function turnPromptText(turn) {
  const user = turn?.items?.find(item => item.type === 'userMessage')
  if (!user) return ''
  return (user.content ?? [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim()
}

function turnAnswerText(turn) {
  return (turn?.items ?? [])
    .filter(item => item.type === 'agentMessage' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n\n')
    .trim()
}

// Desktop activity rows: a thinking headline plus Gemini's plan/activity steps.
function applyProcessStatus(current, event) {
  const summary = typeof event.summary === 'string' ? event.summary.trim().slice(0, 500) : ''
  const steps = (Array.isArray(event.steps) ? event.steps : [])
    .filter(step => typeof step === 'string' && step.trim())
    .map(step => step.trim().slice(0, 300)).slice(0, 20)
  const key = summary + '\u0000' + steps.join('\u0001')
  if (key === current.statusKey) return false
  current.statusKey = key
  const items = current.turn.items
  const reasoningId = current.turn.id + ':reasoning'
  const existing = items.find(item => item.id === reasoningId)
  if (summary) {
    if (existing) existing.content = [summary]
    else items.push({
      type: 'reasoning', id: reasoningId, summary: [], content: [summary],
      status: 'inProgress', at: current.job.at,
    })
  }
  const stepPrefix = current.turn.id + ':step:'
  if (steps.length) {
    for (let index = items.length - 1; index >= 0; index--) {
      if (String(items[index].id).startsWith(stepPrefix)) items.splice(index, 1)
    }
    steps.forEach((text, index) => items.push({
      type: 'claudeTool', id: stepPrefix + index, tool: text, arguments: {}, output: '',
      status: 'inProgress', at: current.job.at,
    }))
  }
  return true
}

function mergeImportedTurns(id, existingTurns, desktopTurns) {
  const existing = Array.isArray(existingTurns) ? [...existingTurns] : []
  if (!Array.isArray(desktopTurns) || desktopTurns.length === 0) {
    return { turns: existing, added: 0 }
  }
  const normalized = value => String(value ?? '').replace(/\s+/g, ' ').trim()
  const known = new Set(existing.map(turn => `${normalized(turnPromptText(turn))}\u0000${normalized(turnAnswerText(turn))}`))
  let added = 0
  for (const entry of desktopTurns) {
    const text = typeof entry?.text === 'string' ? entry.text.trim() : ''
    const answer = typeof entry?.answer === 'string' ? entry.answer.trim() : ''
    if (!text && !answer) continue
    const key = `${normalized(text)}\u0000${normalized(answer)}`
    if (known.has(key)) continue
    known.add(key)
    const turn = conversationTurn(id, randomUUID(), text, chatTimestamp())
    if (answer) turn.items.push({ type: 'agentMessage', id: turn.id + ':answer', text: answer })
    existing.push(turn)
    added++
  }
  return { turns: existing, added }
}

export async function loadGeminiConversations(state, { run } = {}) {
  if (!run && (process.platform !== 'darwin' || !existsSync('/Applications/Gemini.app'))) return
  run ??= geminiDesktop(state)
  let revision = 0, closed = false, importing = false, active
  const discoveredModels = new Set()
  let lastDesktopInfo = null
  let lastDesktopInfoAt = 0
  const store = createSessionStore({
    directory: join(state, 'gemini', 'sessions'), prefix, isId: id => chatUuid.test(id),
    onSave: () => { revision++ },
  })
  const { overrides } = store
  const { follow, notify, onCatalogChange } = createBridgeSubscriptions()
  function currentModels() {
    return buildModels(discoveredModels)
  }
  function session(id) {
    const data = overrides.get(id)
    if (!data) return null
    return {
      id, data, cwd: data.cwd, name: data.title || data.last?.text?.slice(0, 100) || label,
      preview: '', providerInstanceId: driver, model: data.model || defaultModelSlug, gitInfo: {},
      createdAt: chatSeconds(data.createdAt), updatedAt: chatSeconds(data.updatedAt),
      latestUserMessageAt: data.last?.at ?? null, running: active?.id === id ? active : undefined,
    }
  }
  function lookup(id) {
    const row = session(id)
    if (!row) throw Error('Gemini conversation unavailable')
    return row
  }
  function update(id, row, changes) {
    saveBridgeRow({ store, overrides, notify, timestamp: chatTimestamp }, id, row, changes)
  }
  function liveTurn(current) {
    const { turn, partial } = current
    const items = [...turn.items]
    if (partial) items.push({ type: 'agentMessage', id: turn.id + ':answer', text: partial, streaming: true })
    return { ...turn, items, status: 'inProgress', completedAt: null }
  }
  for (const [id, data] of overrides) {
    if (data.last?.status !== 'running') continue
    const endedAt = chatTimestamp()
    const last = { ...data.last, status: 'interrupted', endedAt, error: '请在 Mac 确认上次发送状态' }
    const turn = conversationTurn(id, last.id, last.text, last.at)
    update(id, session(id), { held: true, last, turns: [...data.turns, { ...turn, status: last.status, completedAt: chatSeconds(endedAt) }] })
  }
  async function start(id) {
    const row = lookup(id)
    const [next, ...queue] = row.data.queue
    if (!next) return
    const job = { ...next, at: chatTimestamp(), status: 'running' }
    const turn = conversationTurn(id, job.id, job.text, job.at)
    const controller = new AbortController()
    const permissions = geminiPermissionRequests(id, turn.id)
    const current = active = { id, job, turn, permissions, terminate: () => controller.abort() }
    update(id, row, { queue, last: job, title: row.data.title || job.text.trim().slice(0, 100) })
    let error = null
    try {
      const imagePaths = (job.images ?? []).map(({ path }) => path).filter(Boolean)
      const promptText = imagePaths.length
        ? [job.text, ...imagePaths.map(path => `Attached image: ${path}`)].filter(Boolean).join('\n\n')
        : job.text
      const requestedModel = row.data.model && row.data.model !== defaultModelSlug ? row.data.model : undefined
      const result = await run('send', {
        text: promptText,
        desktopId: row.data.desktopId,
        ...(requestedModel ? { model: requestedModel } : {}),
      }, (event, control) => {
        if (event.type === 'binding') update(id, row, { desktopId: event.desktopId })
        if (event.type === 'submitted') update(id, row, { submitted: true })
        if (permissions.observe(event, control?.write)) notify(id, true)
        if (event.type === 'status' && applyProcessStatus(current, event)) notify(id, false)
        if (event.type === 'snapshot') {
          current.partial = event.text
          notify(id, false)
        }
      }, controller.signal)
      if (!overrides.get(id).desktopId || !result.markdown) throw Error('Gemini 未确认会话或回复')
      current.partial = result.markdown
    } catch (cause) {
      if (!current.stopping) error = cause.message || 'Gemini Desktop unavailable'
    } finally {
      permissions.clear()
    }
    const endedAt = chatTimestamp()
    const status = current.stopping ? 'interrupted' : error ? 'failed' : 'completed'
    for (const item of current.turn.items) {
      if (item.type === 'reasoning' || item.type === 'claudeTool') {
        item.status = status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'interrupted'
      }
    }
    const last = { ...job, status, error, endedAt }
    const settled = { ...liveTurn(current), status, completedAt: chatSeconds(endedAt) }
    for (const item of settled.items) if (item.type === 'agentMessage') item.streaming = false
    active = null
    const latest = overrides.get(id)
    update(id, row, {
      last,
      turns: [...row.data.turns, settled],
      held: status !== 'completed' && !current.promoteQueued && (latest?.queue?.length ?? 0) > 0,
    })
    kick()
  }
  function kick() {
    if (closed || active || importing) return
    const next = [...overrides].filter(([, data]) => data.queue.length && !data.held && !(data.submitted && !data.desktopId))
      .sort((a, b) => a[1].queue[0].requestedAt.localeCompare(b[1].queue[0].requestedAt))[0]
    if (next) void start(next[0]).catch(error => {
      closed = true
      console.error('Gemini queue suspended:', error.message)
    })
  }
  function prompt(id, requestId, text, images = []) {
    const data = lookup(id).data
    const hasImages = Array.isArray(images) && images.length > 0
    if (!chatUuid.test(requestId) || typeof text !== 'string' || (!text.trim() && !hasImages))
      throw Error('Gemini Desktop requires a message or attachment')
    if (data.accepted?.includes(requestId)) return
    if (data.submitted && !data.desktopId) throw Error('请先确认 Mac 上未绑定的 Gemini 对话')
    return queuePrompt({ lookup, session, update, kick }, id, requestId, text, images)
  }
  let available = false
  async function probe() {
    const state = await run('probe').catch(() => null)
    available = Boolean(state?.trusted && state.running && !state.hidden && state.windows === 1 && state.displayAvailable)
  }
  async function desktopInfo() {
    const { chats = [], usage, model, models, busy } = await run('list')
    if (typeof model === 'string' && model.trim()) discoveredModels.add(model.trim())
    if (Array.isArray(models)) {
      for (const entry of models) {
        if (typeof entry === 'string' && entry.trim()) discoveredModels.add(entry.trim())
      }
    }
    const ids = new Map()
    for (const { id } of chats) ids.set(id, (ids.get(id) ?? 0) + 1)
    const info = {
      chats: chats.filter(chat => chat.id && chat.title && ids.get(chat.id) === 1),
      model,
      usage,
      busy,
    }
    lastDesktopInfo = info
    lastDesktopInfoAt = Date.now()
    return info
  }
  async function syncHistory(id) {
    const row = lookup(id)
    const desktopId = row.data.desktopId
    if (!desktopId) throw Error('该 Gemini 会话尚未绑定桌面对话')
    if (active || importing) throw Error('请等待当前 Gemini 任务结束')
    importing = true
    try {
      const history = await run('history', { desktopId, text: '' })
      if (history.desktopId !== desktopId) throw Error('Gemini 会话已切换')
      const { turns, added } = mergeImportedTurns(id, row.data.turns, history.turns)
      if (added > 0) update(id, row, { turns, partialHistory: true })
      else notify(id, false)
      return { synced: added, total: turns.length, partial: Boolean(history.partial) }
    } finally {
      importing = false
      kick()
    }
  }
  kick()
  return {
    probe,
    follow, onCatalogChange, prompt, syncHistory, revision: () => revision,
    close() {
      closed = true
      active?.terminate()
      run.close?.()
    },
    async workspaceForThread(id) { return lookup(id).cwd },
    providerInfo: () => ({
      instanceId: driver, driver, displayName: label, enabled: true, installed: true,
      version: null, status: available ? 'ready' : 'warning', auth: { status: 'unknown' }, checkedAt: chatTimestamp(),
      models: currentModels(),
    }),
    desktopInfo,
    async usageReport() {
      if (lastDesktopInfo && Date.now() - lastDesktopInfoAt < 30_000) return lastDesktopInfo
      return await desktopInfo()
    },
    async create(cwd, requestId, { desktopId, model } = {}) {
      if (!chatUuid.test(requestId)) throw Error('Invalid Gemini request')
      const existing = session(prefix + requestId)
      if (existing && existing.cwd !== cwd) throw Error('Gemini project mismatch')
      if (existing && existing.data.importId !== desktopId) throw Error('Gemini request changed')
      if (existing) return existing.id
      const selection = model && model !== defaultModelSlug ? { model } : {}
      const create = extra => createBridgeThread({
        cwd, requestId, selection, prefix, label, session, save: store.save, defaultSlug: defaultModelSlug, extra,
      })
      if (!desktopId) return create({ turns: [] })
      if (active || importing) throw Error('请等待当前 Gemini 任务结束')
      importing = true
      try {
        const chat = (await desktopInfo()).chats.find(item => item.id === desktopId)
        if (!chat) throw Error('请刷新 Gemini 会话列表')
        const bound = [...overrides].find(([, data]) => data.desktopId === desktopId)
        if (bound) {
          if (bound[1].cwd !== cwd || bound[1].archivedAt) throw Error('该对话已关联其他项目或已归档')
          return bound[0]
        }
        const history = await run('history', { desktopId, text: '' })
        if (history.desktopId !== desktopId) throw Error('Gemini 会话已切换')
        const turns = history.turns.map(({ text, answer }) => {
          const turn = conversationTurn(prefix + requestId, randomUUID(), text, chatTimestamp())
          turn.items.push({ type: 'agentMessage', id: turn.id + ':answer', text: answer })
          return turn
        })
        const id = await create({ desktopId, importId: desktopId, title: chat.title, turns, partialHistory: true })
        notify(id, true)
        return id
      } finally {
        importing = false
        kick()
      }
    },
    async catalog(archived = false) {
      const projects = new Map(), threads = []
      for (const id of overrides.keys()) {
        const row = session(id)
        if (Boolean(row.data.archivedAt) !== archived) continue
        const thread = threadShell(row)
        applyRunSummary(thread, row)
        threads.push(thread)
        bridgeProject(projects, thread, row.cwd)
      }
      return { threads, projects: [...projects.values()] }
    },
    async detail(id, { bounded, cursor } = {}) {
      const row = lookup(id)
      const turns = [...row.data.turns]
      if (row.running) turns.push(liveTurn(row.running))
      return paginateDetail({ id, row, turns, running: row.running, job: row.data.last,
        modelSlug: defaultModelSlug, bounded, cursor, label, applySummary: applyRunSummary })
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      const row = lookup(id)
      if (command.type === 'message.dispatch') {
        if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
            command.deliveryIntent === 'restart' || typeof command.text !== 'string' ||
            (!command.text.trim() && !attachments?.files?.length && !attachments?.images?.length)) {
          throw Error('Gemini Desktop 无法发送此消息')
        }
        if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active') {
          throw Error('请将追问加入队列，或使用队列插队发送')
        }
        return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
      }
      if (command.type === 'thread.model-selection.set') {
        const { chosen } = selectBridgeModel({
          models: currentModels(),
          selection: command.modelSelection,
          driver,
          label,
        })
        return update(id, row, { model: chosen.isDefault ? null : chosen.slug })
      }
      if (dispatchBridgeCommand(command, { id, row, update, kick, label, touch: () => notify(id, true) })) return
      throw Error('Gemini Desktop 不支持此操作')
    },
  }
}
