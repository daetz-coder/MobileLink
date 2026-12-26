// Shared plumbing for the chat bridges (Claude Code, Antigravity, and future engines).
// Engine-specific transcript parsing and process streams stay in each bridge.
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { isAbsolute, basename, join } from 'node:path'
import { nextSequence, projectTurns, queueRunId } from './t3-desktop.mjs'

export const chatUuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
export const chatTimestamp = () => new Date().toISOString()
export const chatSeconds = value => Date.parse(value) / 1000

export function parseLine(line) {
  try { return JSON.parse(line) } catch { return null }
}
export function messageBlocks(message) {
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }]
  return Array.isArray(message?.content) ? message.content : []
}
export function latestOrdinal(projection) {
  return projection.turnItems.at(-1)?.ordinal ?? null
}
// Catalogs expose one project per workspace; bridges share the same shape.
export function bridgeProject(projects, thread, cwd) {
  if (projects.has(thread.projectId)) return
  projects.set(thread.projectId, {
    id: thread.projectId, title: basename(cwd) || '/', workspaceRoot: cwd,
    defaultModelSelection: null, scripts: [], createdAt: thread.createdAt, updatedAt: thread.updatedAt,
  })
}
export function saveBridgeRow({ store, overrides, notify, timestamp }, id, row, changes) {
  store.save(id, {
    cwd: row.cwd, createdAt: new Date(row.createdAt * 1000).toISOString(), queue: [],
    ...overrides.get(id), ...changes, updatedAt: timestamp(),
  })
  notify(id, true)
}
export function textOfBlocks(parts) {
  if (!Array.isArray(parts)) return ''
  return parts.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n')
}
export function conversationTurn(id, itemId, text, at) {
  return {
    id: id + ':run:' + itemId, startedAt: chatSeconds(at), completedAt: chatSeconds(at), status: 'completed',
    items: [{ type: 'userMessage', id: itemId, content: [{ type: 'text', text }] }],
  }
}

// One JSON document per bridge thread, written atomically under a private state directory.
// Large turn histories are stored in a companion `.turns.json` file written only when `turns` changes.
export function createSessionStore({ directory, prefix, isId, onSave }) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const overrides = new Map()
  const savedTurns = new Map()
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith('.json') || file.name.endsWith('.turns.json')) continue
    const id = file.name.slice(0, -5)
    if (!isId(id)) continue
    const data = parseLine(readFileSync(join(directory, file.name), 'utf8'))
    if (data && typeof data.cwd === 'string' && isAbsolute(data.cwd) && Array.isArray(data.queue)) {
      const turnsFile = join(directory, id + '.turns.json')
      // Only a successfully read companion file can be skipped on the next save.
      try {
        const externalTurns = parseLine(readFileSync(turnsFile, 'utf8'))
        if (Array.isArray(externalTurns)) {
          data.turns = externalTurns
          savedTurns.set(prefix + id, externalTurns)
        }
      } catch {}
      overrides.set(prefix + id, data)
    }
  }
  const sessionId = id => id.slice(prefix.length)
  return {
    overrides,
    save(id, data) {
      const sid = sessionId(id)
      const target = join(directory, sid + '.json')
      const temporary = target + '.tmp'
      let payload = data
      if (Array.isArray(data?.turns)) {
        const { turns, ...meta } = data
        payload = meta
        if (turns !== savedTurns.get(id)) {
          const turnsTarget = join(directory, sid + '.turns.json')
          const turnsTemp = turnsTarget + '.tmp'
          writeFileSync(turnsTemp, JSON.stringify(turns), { mode: 0o600 })
          renameSync(turnsTemp, turnsTarget)
          savedTurns.set(id, turns)
        }
      }
      writeFileSync(temporary, JSON.stringify(payload), { mode: 0o600 })
      renameSync(temporary, target)
      overrides.set(id, data)
      onSave?.()
    },
  }
}

// Per-thread followers and catalog listeners used by the socket subscriptions.
export function createBridgeSubscriptions() {
  const listeners = new Map()
  const catalogListeners = new Set()
  function notify(id, catalog) {
    for (const listener of listeners.get(id) ?? []) listener(catalog)
    if (catalog) for (const listener of catalogListeners) listener()
  }
  function follow(id, listener) {
    const subscription = listeners.get(id) ?? new Set()
    listeners.set(id, subscription)
    subscription.add(listener)
    return {
      connect() {},
      stop() {
        subscription.delete(listener)
        // A listener can outlive its turn and stop after a newer follow re-registered
        // the thread; only remove the map entry while it still holds this set.
        if (!subscription.size && listeners.get(id) === subscription) listeners.delete(id)
      },
    }
  }
  function onCatalogChange(listener) {
    catalogListeners.add(listener)
    return () => catalogListeners.delete(listener)
  }
  return { notify, follow, onCatalogChange }
}

// Shared thread summary for the catalog. Engines add their own fields afterwards.
export function applyRunSummary(thread, row, { activeSubagents = 0, resultFallback = true } = {}) {
  const job = row.running?.job ?? row.data?.last
  thread.archivedAt = row.data?.archivedAt ?? null
  thread.pinnedAt = row.data?.pinnedAt ?? null
  thread.latestUserMessageAt = row.running?.job.at ?? row.latestUserMessageAt
  thread.queuedMessageCount = (row.data?.queue ?? []).length
  if (!thread.archivedAt && activeSubagents > 0) thread.activeSubagentCount = activeSubagents
  if (!job || (resultFallback && !row.running && row.latestUserMessageId !== job.id &&
      chatSeconds(row.latestUserMessageAt) > chatSeconds(job.endedAt ?? job.at))) {
    if (resultFallback && row.result) {
      thread.latestRunId = row.id + ':run:' + row.latestUserMessageId
      thread.latestRunStartedAt = row.latestUserMessageAt
      thread.latestRunCompletedAt = row.result.completedAt
      thread.status = row.result.status
    }
    return
  }
  const run = conversationTurn(row.id, job.id, job.text, job.at).id
  thread.latestRunId = run
  thread.activeRunId = row.running || (job.delegated && job.status === 'running') ? run : null
  thread.pendingRuntimeRequest = row.running?.permissions?.summary() ?? null
  thread.latestRunStartedAt = job.at
  thread.latestRunCompletedAt = job.endedAt ?? null
  thread.status = row.running ? 'running' : job.status === 'running' ? (job.delegated ? 'running' : 'interrupted') : job.status
  thread.lastError = job.error ?? null
}

export function interruptedJob(row) {
  const last = row.data?.last
  return !row.running && last?.status === 'running'
    ? { ...last, status: 'interrupted' }
    : last
}

export async function queuePrompt({ lookup, session, update, kick, startNow }, id, requestId, text, images = []) {
  await lookup(id)
  let row = session(id)
  const pending = row.data?.queue ?? []
  const accepted = row.data?.accepted ?? []
  if (accepted.includes(requestId) || row.data?.last?.id === requestId || pending.some(job => job.id === requestId)) return
  const unconfirmedRunning = row.data?.last?.status === 'running' && !row.running && !row.data?.last?.delegated
  const held = Boolean(row.data?.held || unconfirmedRunning)
  const nextAccepted = [...accepted, requestId].slice(-1024)
  const entry = {
    id: requestId, clientUserMessageId: requestId, text,
    ...(images.length ? { images } : {}), revision: randomUUID(), requestedAt: chatTimestamp(),
    editable: true, canSteer: false,
  }
  if (startNow && !row.running && !held && pending.length === 0) {
    if (await startNow(id, row, entry, nextAccepted)) return
    row = session(id)
    if (!row) return
    const latestPending = row.data?.queue ?? []
    const latestAccepted = row.data?.accepted ?? []
    if (latestAccepted.includes(requestId) || row.data?.last?.id === requestId || latestPending.some(job => job.id === requestId)) return
    const latestHeld = Boolean(row.data?.held || (row.data?.last?.status === 'running' && !row.running && !row.data?.last?.delegated))
    update(id, row, {
      held: latestHeld,
      accepted: [...latestAccepted, requestId].slice(-1024),
      queue: [...latestPending, entry],
    })
    kick(id)
    return
  }
  update(id, row, {
    held,
    accepted: nextAccepted,
    queue: [...pending, entry],
  })
  kick(id)
}

export function selectBridgeModel({ models, selection, driver, label }) {
  const chosen = models.find(candidate => candidate.slug === selection?.model)
  const effort = selection?.options?.find(option => option.id === 'reasoningEffort')?.value
  const options = chosen?.capabilities?.optionDescriptors?.[0]?.options
  if (selection?.instanceId !== driver || !chosen || (effort !== undefined && !options?.some(option => option.id === effort))) {
    throw Error(`The selected ${label} model or reasoning effort is unavailable`)
  }
  return { chosen, effort }
}

export async function createBridgeThread({ cwd, requestId, selection = {}, prefix, label, session, save, defaultSlug, index, extra = {} }) {
  if (!(await stat(cwd)).isDirectory()) throw Error(`${label} workspace is unavailable`)
  const id = prefix + requestId
  if (index) await index()
  const previous = session(id)
  if (previous && previous.cwd !== cwd) throw Error(`${label} request belongs to another workspace`)
  if (!previous) {
    const at = chatTimestamp()
    const { model: chosen, effort, runtimeMode } = selection
    save(id, { cwd, createdAt: at, updatedAt: at, queue: [], ...extra,
      ...(runtimeMode ? { runtimeMode } : {}), ...(chosen && chosen !== defaultSlug ? { model: chosen } : {}), ...(effort ? { effort } : {}) })
  }
  return id
}

export function terminateChild(child) {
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

// Commands every bridge handles the same way. Returns false when the engine must continue.
export function dispatchBridgeCommand(command, { id, row, update, kick, touch, label }) {
  switch (command.type) {
    case 'thread.visit': return true
    case 'runtime-request.respond':
      if (!row.running?.permissions) throw Error(`This ${label} request has already closed`)
      row.running.permissions.respond(command)
      touch()
      return true
    case 'thread.archive': update(id, row, { archivedAt: chatTimestamp() }); return true
    case 'thread.unarchive': update(id, row, { archivedAt: null }); return true
    case 'thread.pin': update(id, row, { pinnedAt: chatTimestamp() }); return true
    case 'thread.unpin': update(id, row, { pinnedAt: null }); return true
    case 'thread.metadata.update':
      if (command.title?.trim()) { update(id, row, { title: command.title.trim() }); return true }
      return false
    case 'thread.stop':
    case 'run.interrupt':
      if (row.running && (!command.runId || command.runId === row.running.turn.id)) {
        row.running.stopping = true
        row.running.terminate?.()
      }
      return true
    case 'queue.resume':
      update(id, row, { held: false, last: interruptedJob(row) })
      kick(id)
      return true
    case 'queued-run.edit':
    case 'queued-run.cancel':
    case 'queued-run.start':
    case 'queued-message.promote-to-steer': {
      const queue = row.data?.queue ?? []
      const targetId = command.type === 'queued-message.promote-to-steer' ? command.queuedRunId : command.runId
      const queued = queue.find(job => queueRunId(job) === targetId)
      if (!queued) throw Error(`The ${label} queue item changed or has already started`)
      if (command.type === 'queued-run.start') {
        if (row.running) throw Error(`${label} already has an active turn`)
        update(id, row, { held: false, last: interruptedJob(row), queue: [queued, ...queue.filter(job => job !== queued)] })
        kick(id)
        return true
      }
      if (command.type === 'queued-message.promote-to-steer') {
        if (!row.running || row.running.stopping || !command.targetRunId || command.targetRunId !== row.running.turn.id)
          throw Error(`The active ${label} turn changed. Refresh the queue before sending.`)
        update(id, row, { held: false, queue: [queued, ...queue.filter(job => job !== queued)] })
        row.running.promoteQueued = true
        row.running.stopping = true
        row.running.terminate?.()
        return true
      }
      const editing = command.type === 'queued-run.edit'
      if (editing && (!command.text?.trim() || command.attachments?.length)) throw Error('A text edit is required')
      const replacement = { ...queued, text: command.text, revision: randomUUID() }
      update(id, row, { queue: editing ? queue.map(job => job === queued ? replacement : job) : queue.filter(job => job !== queued) })
      return true
    }
  }
  return false
}

// Last page of a thread snapshot: pagination, projection, and pending approvals.
export function paginateDetail({ id, row, turns, running, job, modelSlug, bounded, cursor, label, applySummary, boundedTurns = 12 }) {
  const end = cursor ? turns.findIndex(turn => turn.id === cursor) : turns.length
  if (end < 0) throw Error(`Invalid ${label} history cursor`)
  const start = bounded ? Math.max(0, end - boundedTurns) : 0
  const projection = projectTurns(row, turns.slice(start, end), cursor ? [] : row.data?.queue ?? [], modelSlug)
  applySummary(projection.thread, row)
  if (!running && (row.data?.held || (job?.status === 'running' && !job?.delegated))) {
    for (const run of projection.runs) if (run.status === 'queued') run.queueHeld = true
  }
  const historyCursor = start > 0 ? turns[start].id : null
  const snapshot = { projection, snapshotSequence: nextSequence(), historyCursor,
    hasMoreHistory: Boolean(historyCursor), latestLocalTurnOrdinal: latestOrdinal(projection) }
  return cursor ? snapshot : (running?.permissions?.project(snapshot) ?? snapshot)
}

export function mergeShellCatalogs(snapshot, ...supplements) {
  const present = supplements.filter(Boolean)
  if (present.length === 0) return snapshot
  let projects = snapshot.projects
  let threads = snapshot.threads
  let projectMap = null
  let threadsChanged = false
  for (const supplement of present) {
    if (supplement.projects?.length) {
      projectMap ??= new Map(projects.map(row => [row.id, row]))
      for (const row of supplement.projects) {
        if (!projectMap.has(row.id)) projectMap.set(row.id, row)
      }
    }
    if (supplement.threads?.length) {
      if (!threadsChanged) {
        threads = [...snapshot.threads]
        threadsChanged = true
      }
      threads.push(...supplement.threads)
    }
  }
  if (projectMap) projects = [...projectMap.values()]
  if (!threadsChanged && projects === snapshot.projects) return snapshot
  if (threadsChanged)
    threads.sort((a, b) => (b.updatedAt > a.updatedAt ? 1 : b.updatedAt < a.updatedAt ? -1 : 0))
  return { ...snapshot, projects, threads }
}
