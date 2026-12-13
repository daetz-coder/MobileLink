import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { geminiDesktop } from './gemini-desktop.mjs'
import { threadShell } from './t3-desktop.mjs'
import {
  applyRunSummary, bridgeProject, chatSeconds, chatTimestamp, chatUuid,
  conversationTurn, createBridgeSubscriptions, createBridgeThread, createSessionStore,
  dispatchBridgeCommand, paginateDetail, queuePrompt, saveBridgeRow,
} from './chat-bridge-core.mjs'

const prefix = 'gemini:'
const label = 'Gemini Desktop'
const model = 'gemini-desktop'
export const isGeminiThread = id => typeof id === 'string' && id.startsWith(prefix) && chatUuid.test(id.slice(prefix.length))

export async function loadGeminiConversations(state, { run } = {}) {
  if (!run && (process.platform !== 'darwin' || !existsSync('/Applications/Gemini.app'))) return
  run ??= geminiDesktop(state)
  let revision = 0, closed = false, importing = false, active
  const store = createSessionStore({
    directory: join(state, 'gemini', 'sessions'), prefix, isId: id => chatUuid.test(id),
    onSave: () => { revision++ },
  })
  const { overrides } = store
  const { follow, notify, onCatalogChange } = createBridgeSubscriptions()
  function session(id) {
    const data = overrides.get(id)
    if (!data) return null
    return {
      id, data, cwd: data.cwd, name: data.title || data.last?.text.slice(0, 100) || label,
      preview: '', providerInstanceId: 'gemini', model, gitInfo: {},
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
    const job = { ...next, at: chatTimestamp(), status: 'running' }
    const turn = conversationTurn(id, job.id, job.text, job.at)
    const controller = new AbortController()
    const current = active = { id, job, turn, terminate: () => controller.abort() }
    update(id, row, { queue, last: job, title: row.data.title || job.text.trim().slice(0, 100) })
    let error = null
    try {
      const result = await run('send', { text: job.text, desktopId: row.data.desktopId }, event => {
        if (event.type === 'binding') update(id, row, { desktopId: event.desktopId })
        if (event.type === 'submitted') update(id, row, { submitted: true })
        if (event.type === 'snapshot') {
          current.partial = event.text
          notify(id, false)
        }
      }, controller.signal)
      if (!overrides.get(id).desktopId || !result.markdown) throw Error('Gemini 未确认会话或回复')
      current.partial = result.markdown
    } catch (cause) {
      if (!current.stopping) error = cause.message || 'Gemini Desktop unavailable'
    }
    const endedAt = chatTimestamp()
    const status = current.stopping ? 'interrupted' : error ? 'failed' : 'completed'
    const last = { ...job, status, error, endedAt }
    const settled = { ...liveTurn(current), status, completedAt: chatSeconds(endedAt) }
    for (const item of settled.items) if (item.type === 'agentMessage') item.streaming = false
    active = null
    update(id, row, { last, turns: [...row.data.turns, settled], held: status !== 'completed' && overrides.get(id).queue.length > 0 })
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
  function prompt(id, requestId, text, images) {
    const data = lookup(id).data
    if (!chatUuid.test(requestId) || typeof text !== 'string' || !text.trim() || images?.length)
      throw Error('Gemini Desktop requires a text message')
    if (data.accepted?.includes(requestId)) return
    if (data.submitted && !data.desktopId) throw Error('请先确认 Mac 上未绑定的 Gemini 对话')
    return queuePrompt({ lookup, session, update, kick }, id, requestId, text)
  }
  let available = false
  async function probe() {
    const state = await run('probe').catch(() => null)
    available = Boolean(state?.trusted && state.running && !state.hidden && state.windows === 1 && state.displayAvailable)
  }
  kick()
  return {
    probe,
    follow, onCatalogChange, prompt, revision: () => revision,
    close() { closed = true; active?.terminate() },
    async workspaceForThread(id) { return lookup(id).cwd },
    providerInfo: () => ({
      instanceId: 'gemini', driver: 'gemini', displayName: label, enabled: true, installed: true,
      version: null, status: available ? 'ready' : 'warning', auth: { status: 'unknown' }, checkedAt: chatTimestamp(), models: [],
    }),
    async desktopInfo() {
      const { chats, usage, model, busy } = await run('list')
      const ids = new Map()
      for (const { id } of chats) ids.set(id, (ids.get(id) ?? 0) + 1)
      return { chats: chats.filter(chat => chat.id && chat.title && ids.get(chat.id) === 1), model, usage, busy }
    },
    async create(cwd, requestId, { desktopId } = {}) {
      if (!chatUuid.test(requestId)) throw Error('Invalid Gemini request')
      const existing = session(prefix + requestId)
      if (existing && existing.cwd !== cwd) throw Error('Gemini project mismatch')
      if (existing && existing.data.importId !== desktopId) throw Error('Gemini request changed')
      if (existing) return existing.id
      const create = extra => createBridgeThread({ cwd, requestId, prefix, label, session, save: store.save, extra })
      if (!desktopId) return create({ turns: [] })
      if (active || importing) throw Error('请等待当前 Gemini 任务结束')
      importing = true
      try {
        const chat = (await this.desktopInfo()).chats.find(item => item.id === desktopId)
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
        modelSlug: model, bounded, cursor, label, applySummary: applyRunSummary })
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      const row = lookup(id)
      if (command.type === 'message.dispatch' && !command.attachments?.length && !attachments?.files?.length &&
          !attachments?.images?.length && !command.context?.records?.length && !command.freshContext &&
          !['restart', 'steer'].includes(command.deliveryIntent) && command.dispatchMode?.type !== 'steer_active')
        return prompt(id, command.messageId, command.text)
      if (command.type !== 'queued-message.promote-to-steer' &&
          dispatchBridgeCommand(command, { id, row, update, kick, label, touch: () => notify(id, true) })) return
      throw Error('Gemini Desktop 仅支持文本对话和排队')
    },
  }
}
