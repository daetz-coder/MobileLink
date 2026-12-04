import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { nextSequence, projectTurns, queueRunId, threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const prefix = 'antigravity:'
const driver = 'antigravity'
export const isAntigravityThread = id => typeof id === 'string' && id.startsWith(prefix)
const sessionId = id => id.slice(prefix.length)
const timestamp = () => new Date().toISOString()
const seconds = value => Date.parse(value) / 1000

const reasoningCapability = {
  optionDescriptors: [{
    id: 'reasoningEffort',
    label: 'Reasoning',
    role: 'reasoning',
    type: 'select',
    options: ['low', 'medium', 'high'].map(id => ({ id, label: id })),
  }],
}
const model = {
  slug: 'default',
  name: 'Antigravity',
  isCustom: false,
  isDefault: true,
  capabilities: reasoningCapability,
}
const models = [model]

function parse(line) {
  try { return JSON.parse(line) } catch { return null }
}
function blocks(message) {
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }]
  return Array.isArray(message?.content) ? message.content : []
}
function textOf(parts) {
  if (!Array.isArray(parts)) return ''
  return parts
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
}
function turnFor(id, itemId, text, at) {
  return {
    id: id + ':run:' + itemId,
    startedAt: seconds(at),
    completedAt: seconds(at),
    status: 'completed',
    items: [{ type: 'userMessage', id: itemId, content: [{ type: 'text', text }] }],
  }
}

function appendEvent(turn, row, calls) {
  const at = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp))
    ? row.timestamp : timestamp()
  const key = 'antigravity-item:' + (row.uuid ?? randomUUID())
  for (const [index, block] of blocks(row.message).entries()) {
    const id = key + ':' + index
    if (row.type === 'assistant' && block.type === 'text' && block.text) {
      if (!turn.items.some(item => item.id === id)) {
        turn.items.push({ type: 'agentMessage', id, text: block.text, streaming: false, at })
      }
    }
    if (row.type === 'assistant' && block.type === 'tool_use' && !calls.has(block.id)) {
      const item = {
        type: block.name === 'Bash' && typeof block.input?.command === 'string'
          ? 'commandExecution' : 'claudeTool',
        id,
        tool: block.name,
        arguments: block.input,
        command: block.input?.command,
        output: '',
        aggregatedOutput: '',
        status: 'inProgress',
        at,
      }
      calls.set(block.id, item)
      turn.items.push(item)
    }
    if (row.type === 'user' && block.type === 'tool_result') {
      const item = calls.get(block.tool_use_id)
      if (item) {
        const output = typeof block.content === 'string' ? block.content : textOf(block.content ?? [])
        item.output = item.aggregatedOutput = output.slice(0, 16000)
        item.status = block.is_error ? 'failed' : 'completed'
      }
    }
  }
}

function parseWorkspaceCwd(workspaceUris) {
  try {
    const list = JSON.parse(workspaceUris)
    if (!Array.isArray(list)) return null
    for (const uri of list) {
      if (typeof uri !== 'string') continue
      if (uri.startsWith('file://')) {
        try {
          const decoded = fileURLToPath(uri)
          if (isAbsolute(decoded)) return decoded
        } catch {}
      } else if (isAbsolute(uri)) {
        return uri
      }
    }
  } catch {}
  return null
}

function readDbRows(dbPath) {
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, workspace_uris, status,
             last_modified_time, last_user_input_time
      FROM conversation_summaries
      WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
        AND killed = 0
      ORDER BY last_modified_time DESC
      LIMIT 200
    `).all()
    const map = new Map()
    for (const row of rows) {
      const cid = row.conversation_id
      if (typeof cid !== 'string' || !uuid.test(cid)) continue
      const cwd = parseWorkspaceCwd(row.workspace_uris)
      if (!cwd) continue
      const updatedAtMs = Date.parse(row.last_modified_time)
      const userInputMs = Date.parse(row.last_user_input_time)
      const createdAtMs = Number.isFinite(userInputMs) && userInputMs > 0 ? userInputMs : updatedAtMs
      if (!Number.isFinite(updatedAtMs)) continue
      map.set(prefix + cid, {
        id: prefix + cid,
        conversationId: cid,
        cwd,
        title: (typeof row.title === 'string' && row.title.trim()) ||
          (typeof row.preview === 'string' && row.preview.trim().replace(/\s+/g, ' ').slice(0, 120)) ||
          'Antigravity',
        preview: typeof row.preview === 'string' ? row.preview.trim() : '',
        createdAt: Math.min(createdAtMs, updatedAtMs) / 1000,
        updatedAt: updatedAtMs / 1000,
        latestUserMessageAt: Number.isFinite(userInputMs) && userInputMs > 0
          ? new Date(userInputMs).toISOString()
          : new Date(updatedAtMs).toISOString(),
      })
    }
    return map
  } catch {
    return new Map()
  } finally {
    try { db?.close() } catch {}
  }
}

export async function loadAntigravityConversations(state, {
  home = process.env.ANTIGRAVITY_HOME || join(homedir(), '.gemini', 'antigravity'),
  configuredBinary = process.env.MOBILECODEX_ANTIGRAVITY_BIN,
  launch = spawn,
} = {}) {
  const paths = [
    join(homedir(), '.gemini/antigravity/bin'),
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH ?? '').split(':'),
  ]
  const candidates = configuredBinary
    ? [configuredBinary]
    : paths.filter(isAbsolute).map(dir => join(dir, 'agy'))
  let binary
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue
    if (await stat(candidate).then(info => info.isFile(), () => false) &&
        await access(candidate, constants.X_OK).then(() => true, () => false)) {
      binary = candidate
      break
    }
  }
  if (!binary) return null

  const directory = join(state, 'antigravity')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const overrides = new Map()
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    const id = file.name.slice(0, -5)
    if (!file.isFile() || !file.name.endsWith('.json') || !uuid.test(id)) continue
    const data = parse(readFileSync(join(directory, file.name), 'utf8'))
    if (data && typeof data.cwd === 'string' && isAbsolute(data.cwd) && Array.isArray(data.queue)) {
      overrides.set(prefix + id, data)
    }
  }

  const active = new Map()
  const listeners = new Map()
  const catalogListeners = new Set()
  let dbSessions = new Map(), dbVersion = '', indexedAt = -Infinity, indexing, revision = 0

  async function index(force = false) {
    if (!force && Date.now() - indexedAt < 3000) return dbSessions
    indexing ??= (async () => {
      const dbPath = join(home, 'conversation_summaries.db')
      const walPath = dbPath + '-wal'
      const [dbInfo, walInfo] = await Promise.all([
        stat(dbPath).catch(() => null),
        stat(walPath).catch(() => null),
      ])
      if (!dbInfo?.isFile()) {
        dbSessions = new Map()
        indexedAt = Date.now()
        return dbSessions
      }
      const nextVersion = `${dbInfo.mtimeMs}:${dbInfo.size}:${walInfo?.mtimeMs ?? 0}:${walInfo?.size ?? 0}`
      if (nextVersion !== dbVersion) {
        dbSessions = readDbRows(dbPath)
        dbVersion = nextVersion
      }
      indexedAt = Date.now()
      return dbSessions
    })().finally(() => { indexing = undefined })
    return indexing
  }

  function notify(id, catalog) {
    for (const listener of listeners.get(id) ?? []) listener(catalog)
    if (catalog) for (const listener of catalogListeners) listener()
  }
  function save(id, data) {
    const target = join(directory, sessionId(id) + '.json')
    const temporary = target + '.tmp'
    writeFileSync(temporary, JSON.stringify(data), { mode: 0o600 })
    renameSync(temporary, target)
    overrides.set(id, data)
    revision++
  }
  function session(id) {
    if (!isAntigravityThread(id) || !uuid.test(sessionId(id))) return null
    const data = overrides.get(id)
    const dbRow = dbSessions.get(id)
    if (!data && !dbRow) return null
    return {
      id,
      conversationId: data?.conversationId ?? dbRow?.conversationId ?? null,
      cwd: dbRow?.cwd ?? data.cwd,
      name: data?.title ?? dbRow?.title ?? data?.last?.text?.trim().replace(/\s+/g, ' ').slice(0, 120) ?? 'Antigravity',
      preview: dbRow?.preview ?? '',
      providerInstanceId: driver,
      model: data?.model ?? model.slug,
      reasoningEffort: data?.effort,
      createdAt: dbRow?.createdAt ?? seconds(data.createdAt),
      updatedAt: Math.max(dbRow?.updatedAt ?? 0, data ? seconds(data.updatedAt) : 0),
      gitInfo: {},
      latestUserMessageAt: data?.last?.at ?? dbRow?.latestUserMessageAt ?? null,
      data,
      running: active.get(id),
    }
  }
  async function lookup(id) {
    let row = session(id)
    if (!row) {
      await index()
      row = session(id)
    }
    if (!row) throw Error('Antigravity session is unavailable')
    return row
  }
  function applySummary(thread, row) {
    const job = row.running?.job ?? row.data?.last
    const queue = row.data?.queue ?? []
    thread.archivedAt = row.data?.archivedAt ?? null
    thread.pinnedAt = row.data?.pinnedAt ?? null
    thread.latestUserMessageAt = row.running?.job.at ?? row.latestUserMessageAt
    thread.queuedMessageCount = queue.length
    if (!job) return
    const run = turnFor(row.id, job.id, job.text, job.at).id
    thread.latestRunId = run
    thread.activeRunId = row.running ? run : null
    thread.pendingRuntimeRequest = null
    thread.latestRunStartedAt = job.at
    thread.latestRunCompletedAt = job.endedAt ?? null
    thread.status = row.running ? 'running' : job.status === 'running' ? 'interrupted' : job.status
    thread.lastError = job.error ?? null
  }
  async function catalog(archived = false) {
    await index()
    const linkedConversationIds = new Set()
    for (const data of overrides.values()) {
      if (typeof data.conversationId === 'string' && data.conversationId) {
        linkedConversationIds.add(prefix + data.conversationId)
      }
    }
    const threads = [], projects = new Map()
    for (const id of new Set([...dbSessions.keys(), ...overrides.keys()])) {
      if (!overrides.has(id) && linkedConversationIds.has(id)) continue
      const row = session(id)
      if (!row || Boolean(row.data?.archivedAt) !== archived) continue
      const isDbOnly = !row.data
      if (!isDbOnly && !row.data?.last && !row.data?.queue.length && !(row.data?.turns?.length)) continue
      const thread = threadShell(row)
      applySummary(thread, row)
      threads.push(thread)
      if (!projects.has(thread.projectId)) {
        projects.set(thread.projectId, {
          id: thread.projectId,
          title: basename(row.cwd) || '/',
          workspaceRoot: row.cwd,
          defaultModelSelection: null,
          scripts: [],
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
        })
      }
    }
    return { threads, projects: [...projects.values()] }
  }
  function update(id, row, changes) {
    const now = timestamp()
    save(id, {
      cwd: row.cwd,
      createdAt: new Date(row.createdAt * 1000).toISOString(),
      queue: [],
      ...overrides.get(id),
      ...changes,
      updatedAt: now,
    })
    notify(id, true)
  }
  function interruptedJob(row) {
    const last = row.data?.last
    return !row.running && last?.status === 'running'
      ? { ...last, status: 'interrupted' }
      : last
  }

  async function start(id) {
    if (active.has(id)) return
    let row = await lookup(id)
    row = session(id)
    const [next, ...queue] = row.data?.queue ?? []
    if (!next || row.data.held || row.data.last?.status === 'running' || active.has(id)) return
    const job = { ...next, at: timestamp(), status: 'running' }
    const turn = turnFor(id, job.id, job.text, job.at)
    turn.status = 'inProgress'
    turn.completedAt = null
    const running = { job, turn, partial: '', calls: new Map() }
    active.set(id, running)
    try { update(id, row, { queue, last: job }) }
    catch (error) { active.delete(id); throw error }

    let result, done, code, failed = false
    let remoteConversationId = row.conversationId ?? row.data?.conversationId ?? null
    function terminateChild(child) {
      if (!child || child.exitCode != null || child.signalCode != null) return
      try { child.kill('SIGTERM') } catch {}
      const force = setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) {
          try { child.kill('SIGKILL') } catch {}
        }
      }, 5_000)
      force.unref()
      child.once?.('close', () => clearTimeout(force))
    }

    try {
      const imagePaths = (job.images ?? []).map(({ path }) => path).filter(Boolean)
      const promptText = imagePaths.length
        ? [job.text, ...imagePaths.map(path => `Attached image: ${path}`)].filter(Boolean).join('\n\n')
        : job.text
      const args = [
        '--output-format', 'stream-json',
        '--dangerously-skip-permissions',
        ...(remoteConversationId ? ['--conversation', remoteConversationId] : []),
        ...(row.data.model ? ['--model', row.data.model] : []),
        ...(row.data.effort ? ['--effort', row.data.effort] : []),
        '-p', promptText,
      ]
      let stderrTail = ''
      const child = launch(binary, args, { cwd: row.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
      child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-1000) })
      running.child = child
      running.terminate = () => terminateChild(child)
      done = new Promise(resolve => {
        let settled = false
        const finish = (exitCode) => { if (!settled) { settled = true; resolve(exitCode) } }
        child.once('error', () => { failed = true; finish(1) })
        child.once('close', finish)
      })
      for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
        const event = parse(line)
        if (!event) {
          if (line.trim()) {
            running.partial += (running.partial ? '\n' : '') + line
            notify(id, false)
          }
          continue
        }
        const discoveredId = event.conversation_id ?? event.session_id ?? event.conversationId
          ?? event.step_update?.conversation_id ?? event.result?.conversation_id
        if (typeof discoveredId === 'string' && discoveredId && !remoteConversationId) {
          remoteConversationId = discoveredId
        }
        if (event.event === 'step_update' && event.step_update) {
          const step = event.step_update
          if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
            running.partial += step.text_delta
            notify(id, false)
          }
          continue
        }
        if (event.event === 'result' && event.result) {
          result = {
            is_error: event.result.status !== 'SUCCESS',
            result: event.result.response ?? event.result.error,
          }
          const finalText = typeof event.result.response === 'string' ? event.result.response : running.partial
          if (finalText && !turn.items.some(item => item.type === 'agentMessage')) {
            turn.items.push({
              type: 'agentMessage',
              id: 'antigravity-item:' + randomUUID(),
              text: finalText.trimEnd(),
              streaming: false,
              at: timestamp(),
            })
            running.partial = ''
          }
          notify(id, false)
          continue
        }
        if (event.type === 'result') {
          result = event
          if (typeof event.result === 'string' && event.result && !turn.items.some(item => item.type === 'agentMessage')) {
            turn.items.push({
              type: 'agentMessage',
              id: 'antigravity-item:' + randomUUID(),
              text: event.result,
              streaming: false,
              at: timestamp(),
            })
            running.partial = ''
          }
        } else if (event.type === 'assistant' || event.type === 'user') {
          appendEvent(turn, event, running.calls)
          if (event.type === 'assistant' && textOf(blocks(event.message))) running.partial = ''
        } else if (event.event?.delta?.type === 'text_delta') {
          running.partial += event.event.delta.text
        } else if (typeof event.text === 'string' && event.text) {
          running.partial += event.text
        } else {
          continue
        }
        notify(id, false)
      }
    } catch {
      failed = true
      running.terminate?.()
    } finally {
      code = await done
    }

    const status = running.stopping ? 'interrupted' : !failed && code === 0 && !result?.is_error ? 'completed' : 'failed'
    const error = status === 'failed'
      ? (typeof result?.result === 'string' && result.result.slice(0, 500)) ||
        stderrTail.trim().slice(0, 500) ||
        'Antigravity failed to respond. Check the Mac agy CLI login and workspace.'
      : null
    if (running.partial && !turn.items.some(item => item.type === 'agentMessage')) {
      turn.items.push({
        type: 'agentMessage',
        id: 'antigravity-item:' + randomUUID(),
        text: running.partial,
        streaming: false,
        at: timestamp(),
      })
    }
    const settledTurn = { ...turn, status, completedAt: seconds(timestamp()) }
    const existingTurns = Array.isArray(overrides.get(id)?.turns) ? overrides.get(id).turns : []
    const nextTurns = [...existingTurns.filter(entry => entry.id !== settledTurn.id), settledTurn]
    try {
      update(id, row, {
        held: status !== 'completed',
        ...(remoteConversationId ? { conversationId: remoteConversationId } : {}),
        turns: nextTurns,
        last: { ...job, status, endedAt: timestamp(), error },
      })
    } finally {
      active.delete(id)
      revision++
      notify(id, true)
    }
    if (status === 'completed') kick(id)
  }

  function kick(id) {
    void start(id).catch(error => console.error('Antigravity bridge:', error.code ?? error.name))
  }

  async function prompt(id, requestId, text, images = []) {
    await lookup(id)
    const row = session(id)
    const pending = row.data?.queue ?? []
    const accepted = row.data?.accepted ?? []
    if (accepted.includes(requestId) || row.data?.last?.id === requestId || pending.some(job => job.id === requestId)) return
    update(id, row, {
      held: row.data?.held || (row.data?.last?.status === 'running' && !row.running),
      accepted: [...accepted, requestId].slice(-1024),
      queue: [...pending, {
        id: requestId,
        clientUserMessageId: requestId,
        text,
        ...(images.length ? { images } : {}),
        revision: randomUUID(),
        requestedAt: timestamp(),
        editable: true,
        canSteer: false,
      }],
    })
    kick(id)
  }

  return {
    catalog,
    revision: () => revision,
    onCatalogChange(listener) {
      catalogListeners.add(listener)
      return () => catalogListeners.delete(listener)
    },
    async workspaceForThread(id) { return (await lookup(id)).cwd },
    follow(id, listener) {
      const subscription = listeners.get(id) ?? new Set()
      listeners.set(id, subscription)
      subscription.add(listener)
      return {
        connect() {},
        stop() {
          subscription.delete(listener)
          if (!subscription.size) listeners.delete(id)
        },
      }
    },
    providerInfo: () => ({
      instanceId: driver,
      driver,
      displayName: 'Antigravity',
      enabled: true,
      installed: true,
      version: null,
      status: 'ready',
      auth: { status: 'unknown' },
      checkedAt: timestamp(),
      models,
    }),
    async create(cwd, requestId, selection = {}) {
      if (!(await stat(cwd)).isDirectory()) throw Error('Antigravity workspace is unavailable')
      const id = prefix + requestId
      const previous = session(id)
      if (previous && previous.cwd !== cwd) throw Error('Antigravity request belongs to another workspace')
      if (!previous) {
        const at = timestamp()
        const { model: chosen, effort } = selection
        save(id, {
          cwd,
          createdAt: at,
          updatedAt: at,
          queue: [],
          turns: [],
          ...(chosen && chosen !== model.slug ? { model: chosen } : {}),
          ...(effort ? { effort } : {}),
        })
      }
      return id
    },
    prompt,
    async detail(id, { bounded, cursor } = {}) {
      const current = await lookup(id)
      const running = current.running
      const job = running?.job ?? current.data?.last
      const turns = [...(Array.isArray(current.data?.turns) ? current.data.turns : [])]
      if (!turns.length && current.preview) {
        turns.push({
          id: id + ':preview',
          startedAt: current.createdAt,
          completedAt: current.updatedAt,
          status: 'completed',
          items: [{
            type: 'agentMessage',
            id: id + ':preview-msg',
            text: current.preview,
            streaming: false,
            at: new Date(current.updatedAt * 1000).toISOString(),
          }],
        })
      }
      if (running) {
        const live = { ...running.turn, items: [...running.turn.items] }
        if (running.partial) {
          live.items.push({ type: 'agentMessage', id: id + ':stream', text: running.partial, streaming: true })
        }
        turns.push(live)
      }
      const end = cursor ? turns.findIndex(turn => turn.id === cursor) : turns.length
      if (end < 0) throw Error('Invalid Antigravity history cursor')
      const start = bounded ? Math.max(0, end - 12) : 0
      const projection = projectTurns(current, turns.slice(start, end), cursor ? [] : current.data?.queue ?? [], model.slug)
      applySummary(projection.thread, current)
      if (!running && (current.data?.held || job?.status === 'running')) {
        for (const run of projection.runs) if (run.status === 'queued') run.queueHeld = true
      }
      const historyCursor = start > 0 ? turns[start].id : null
      return {
        projection,
        snapshotSequence: nextSequence(),
        historyCursor,
        hasMoreHistory: Boolean(historyCursor),
        latestLocalTurnOrdinal: projection.turnItems.at(-1)?.ordinal ?? null,
      }
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      await lookup(id)
      const row = session(id)
      switch (command.type) {
        case 'thread.visit': return
        case 'thread.model-selection.set': {
          const selection = command.modelSelection
          const chosen = models.find(candidate => candidate.slug === selection?.model)
          const effort = selection?.options?.find(option => option.id === 'reasoningEffort')?.value
          const options = chosen?.capabilities?.optionDescriptors[0]?.options
          if (selection?.instanceId !== driver || !chosen || (effort !== undefined && !options?.some(option => option.id === effort))) {
            throw Error('The selected Antigravity model or reasoning effort is unavailable')
          }
          return update(id, row, { model: chosen.isDefault ? null : chosen.slug, effort: effort ?? null })
        }
        case 'thread.archive': return update(id, row, { archivedAt: timestamp() })
        case 'thread.unarchive': return update(id, row, { archivedAt: null })
        case 'thread.pin': return update(id, row, { pinnedAt: timestamp() })
        case 'thread.unpin': return update(id, row, { pinnedAt: null })
        case 'thread.metadata.update':
          if (command.title?.trim()) return update(id, row, { title: command.title.trim() })
          break
        case 'thread.stop':
        case 'run.interrupt':
          if (row.running && (!command.runId || command.runId === row.running.turn.id)) {
            row.running.stopping = true
            row.running.terminate?.()
          }
          return
        case 'queue.resume':
          update(id, row, { held: false, last: interruptedJob(row) })
          kick(id)
          return
        case 'queued-run.edit':
        case 'queued-run.cancel':
        case 'queued-run.start': {
          const queue = row.data?.queue ?? []
          const queued = queue.find(job => queueRunId(job) === command.runId)
          if (!queued) throw Error('The Antigravity queue item changed or has already started')
          if (command.type === 'queued-run.start') {
            if (row.running) throw Error('Antigravity already has an active turn')
            update(id, row, { held: false, last: interruptedJob(row), queue: [queued, ...queue.filter(job => job !== queued)] })
            kick(id)
            return
          }
          const editing = command.type === 'queued-run.edit'
          if (editing && (!command.text?.trim() || command.attachments?.length)) throw Error('A text edit is required')
          const replacement = { ...queued, text: command.text, revision: randomUUID() }
          return update(id, row, { queue: editing ? queue.map(job => job === queued ? replacement : job) : queue.filter(job => job !== queued) })
        }
        case 'message.dispatch':
          if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
              command.deliveryIntent === 'restart' || typeof command.text !== 'string' ||
              (!command.text.trim() && !attachments?.files.length && !attachments?.images.length) ||
              typeof command.messageId !== 'string' || !uuid.test(command.messageId))
            throw Error('This Antigravity connection cannot send this message')
          if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active')
            throw Error('Queue a follow-up to send it after the Antigravity turn')
          return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
      }
      throw Error('This operation is unavailable for Antigravity chats')
    },
  }
}
