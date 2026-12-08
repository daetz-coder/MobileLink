import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { harnessInteractions } from './harness-interactions.mjs'
import { latestOrdinal } from './chat-bridge-core.mjs'
import { nextSequence, projectTurns, queueRunId, threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'

const prefix = 'dsh:'
const workspaceMutations = new Map([
  ['thread.archive', 'archive'], ['thread.unarchive', 'unarchive'],
  ['thread.pin', 'pin'], ['thread.unpin', 'unpin'],
])
export const isHarnessThread = id => typeof id === 'string' && id.startsWith(prefix)
const threadId = id => prefix + id
const sessionId = id => id.slice(prefix.length)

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
  return { ...snapshot, threads, projects }
}

const runId = (id, turn) => id + ':turn:' + turn
const modelSlug = (provider, model) => encodeURIComponent(provider) + '/' + model

function threadWithModel(thread, row) {
  const models = row.projections?.values?.modelSelection
  const selected = models?.next ?? models?.lastUsed
  if (selected?.provider && selected?.model) {
    thread.modelSelection.model = modelSlug(selected.provider, selected.model)
    if (selected.reasoningEffort) {
      thread.modelSelection.options = [{ id: 'reasoning', value: selected.reasoningEffort }]
    }
  }
  return thread
}

function terminalStatus(reason) {
  switch (reason) {
    case 'completed': return 'completed'
    case 'error':
    case 'blocked':
    case 'max-tokens': return 'failed'
    case 'aborted':
    case 'interrupted':
    case 'forked': return 'interrupted'
    default: return 'cancelled'
  }
}

function applyTurnSummary(thread, turn, waiting = false) {
  if (!turn) return
  const id = runId(thread.id, turn.number)
  thread.latestRunId = id
  thread.status = turn.status
  thread.activeRunId = turn.status === 'running' ? id : null
  thread.latestRunStartedAt = turn.startedAt ?? null
  thread.latestRunCompletedAt = turn.completedAt ?? null
  if (turn.error) thread.lastError = turn.error
  if (waiting) thread.blockedOnThreadWait = true
}

function validEventTime(time) {
  return Number.isFinite(time) && Math.abs(time) <= 8.64e15
}

function isoEventTime(time) {
  return validEventTime(time) ? new Date(time).toISOString() : null
}

function lastTurn(records, row) {
  const lifecycle = row.projections?.values?.mobilePushLifecycle
  const last = records.findLast(record => {
    const event = record?.event
    return (event?.type === 'turn/start' || event?.type === 'turn/end') && Number.isSafeInteger(event.data?.turn)
  })?.event
  const number = last?.data?.turn ?? lifecycle?.openTurn ?? lifecycle?.lastTurnEnd?.turn
  if (!Number.isSafeInteger(number)) return null
  const started = records.find(record => record?.event?.type === 'turn/start' && record.event.data?.turn === number)?.event
  const ended = last?.type === 'turn/end' ? last : null
  const reason = ended?.data?.reason?.kind ?? (lifecycle?.lastTurnEnd?.turn === number ? lifecycle.lastTurnEnd.reason : null)
  const error = ended?.data?.reason?.error?.message
  return {
    number,
    status: reason ? terminalStatus(reason) : row.running ? 'running' : 'interrupted',
    startedAt: isoEventTime(started?.time),
    completedAt: isoEventTime(ended?.time),
    error: typeof error === 'string' ? error.slice(0, 1000) : null,
  }
}

function sessionThread(row) {
  const values = row.projections?.values
  const updatedAt = row.updatedAt / 1000
  return {
    id: threadId(row.sessionId),
    cwd: row.cwd,
    name: values?.title || 'DeepSeek Harness',
    model: values?.modelSelection?.next?.model || values?.modelSelection?.lastUsed?.model || 'default',
    providerInstanceId: 'dsh',
    createdAt: updatedAt,
    updatedAt,
    status: { type: row.running ? 'active' : 'idle' },
  }
}

function decodeCursor(cursor) {
  if (!cursor) return {}
  const match = /^(\d+):(\d+)$/.exec(cursor)
  const throughSeq = Number(match?.[1]), beforeSeq = Number(match?.[2])
  if (!Number.isSafeInteger(throughSeq) || !Number.isSafeInteger(beforeSeq) ||
      beforeSeq < 1 || beforeSeq > throughSeq)
    throw Error('Invalid Harness history cursor')
  return { throughSeq, beforeSeq }
}

function textContent(content) {
  return content.filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n')
}

function queuedPrompts(values) {
  const inbox = values?.inbox
  return ['next-step', 'next-turn'].flatMap(target => (inbox?.[target] ?? []).flatMap(message => {
    if (message.source?.kind !== 'user' || !Array.isArray(message.content) ||
        typeof message.id !== 'string') return []
    const text = textContent(message.content)
    if (!text) return []
    return [{
      id: message.id,
      text,
      clientUserMessageId: message.source.rpcId,
      revision: createHash('sha256').update(JSON.stringify([target, message.content])).digest('hex'),
      editable: message.content.every(part => part.type === 'text'),
      canSteer: target === 'next-turn',
    }]
  }))
}

function toolArguments(raw) {
  if (typeof raw !== 'string') return raw ?? {}
  try { return JSON.parse(raw) }
  catch { return raw.slice(0, 4000) }
}

function toolItem(id, event, turn, calls) {
  const { data, seq, type } = event
  const result = type === 'tool/result' ? data.message : type === 'tool/ptc-dispatch' ? data : null
  const callId = data.subCallId ?? data.callId ?? result?.toolCallId
  if (typeof callId !== 'string') return
  const previous = calls.get(callId)
  const args = data.arguments === undefined ? previous?.arguments ?? {} : toolArguments(data.arguments)
  const name = data.name ?? previous?.tool ?? 'Tool'
  const output = Array.isArray(result?.content) ? textContent(result.content).slice(0, 16000) : ''
  const item = {
    id: previous?.id ?? id + ':event:' + seq,
    seq: previous?.seq ?? seq,
    type: 'harnessTool',
    nativeItemRef: { driver: 'dsh', nativeId: callId, strength: 'strong' },
    tool: name,
    arguments: args,
    output,
    status: result?.isError ? 'failed' : result ? 'completed' : 'inProgress',
  }
  if (['bash', 'exec_command'].includes(name) && typeof args?.command === 'string') {
    Object.assign(item, {
      type: 'commandExecution', command: args.command, aggregatedOutput: output,
      exitCode: result?.meta?.exitCode,
    })
  }
  if (name === 'str_replace_editor' && result && !result.isError &&
      typeof args.path === 'string' && ['create', 'str_replace', 'insert'].includes(args.command)) {
    const oldStr = typeof args.old_str === 'string' ? args.old_str.slice(0, 8000) : ''
    const replacement = args.command === 'create' ? args.file_text : args.new_str
    const newStr = typeof replacement === 'string' ? replacement.slice(0, 8000) : ''
    Object.assign(item, {
      type: 'fileChange', oldStr, newStr,
      changes: [{ path: args.path, kind: { type: args.command === 'create' ? 'create' : 'update' } }],
    })
  }
  if (name === 'write' && result && !result.isError &&
      typeof args.file_path === 'string' && typeof args.content === 'string') {
    Object.assign(item, {
      type: 'fileChange', newStr: args.content.slice(0, 8000),
      changes: [{ path: args.file_path, kind: { type: 'update' } }],
    })
  }
  const changes = result?.meta?.changes
  if (Array.isArray(changes) && changes.length && changes.every(change =>
    typeof change?.path === 'string' && typeof change.diff === 'string')) {
    Object.assign(item, {
      type: 'fileChange',
      changes: changes.map(change => ({ path: change.path, diff: change.diff.slice(0, 16000), kind: { type: change.operation } })),
    })
  }
  if (previous) Object.assign(previous, item)
  else {
    turn.items.push(item)
    calls.set(callId, item)
  }
}

function historyTurns(id, records, running, live, children, olderPage) {
  const turns = new Map()
  const calls = new Map()
  const childResults = new Map()
  let currentTurn = records.find(record => Number.isSafeInteger(record?.event?.data?.turn))?.event.data.turn
  for (const record of records) {
    const event = record?.event
    if (!event || typeof event !== 'object') continue
    const { time, seq, type, surfaceOp } = event
    const data = event.data && typeof event.data === 'object' ? event.data : {}
    if ((type === 'turn/start' || type === 'turn/end') && !Number.isSafeInteger(data.turn)) continue
    if (Number.isSafeInteger(data.turn)) currentTurn = data.turn
    if (currentTurn == null) continue
    const turn = turns.get(currentTurn) ?? {
      id: runId(id, currentTurn),
      startedAt: validEventTime(time) ? time / 1000 : null,
      status: 'completed',
      items: [],
    }
    turns.set(currentTurn, turn)
    if (type === 'turn/end') {
      if (validEventTime(time)) turn.completedAt = time / 1000
      turn.status = terminalStatus(data.reason?.kind)
    }
    if (type === 'agent/inbox/spliced' || type === 'user/message') {
      const messages = type === 'user/message' ? [data.message ?? data] : data.inserted ?? []
      for (const message of messages) {
        if (message.source?.kind === 'subagent-settled' && Array.isArray(message.content)) {
          const result = textContent(message.content)
          if (result) childResults.set(message.source.senderSessionId, result.slice(0, 16000))
        }
      }
    }
    if (surfaceOp?.op === 'replace') {
      for (const prior of turns.values()) {
        prior.items = prior.items.filter(item => item.seq < surfaceOp.startSeq || item.seq > surfaceOp.endSeq)
      }
    } else if (surfaceOp !== 'append' &&
      !['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(type)) continue
    if (['tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(type)) {
      toolItem(id, event, turn, calls)
      continue
    }
    const user = type === 'user/message'
    if (!user && type !== 'assistant/message') continue
    const message = user ? data.message ?? data : data.message
    // DSH persists injected agent context as user-role events too.
    if (user && !['user', 'retry'].includes(message?.source?.kind)) continue
    const content = message?.content
    if (!Array.isArray(content)) continue
    const text = textContent(content)
    if (!text) continue
    const itemId = id + ':event:' + seq
    if (user) {
      turn.items.push({
        type: 'userMessage', id: itemId, seq, clientId: message.source?.rpcId,
        content: [{ type: 'text', text }],
      })
    } else turn.items.push({ type: 'agentMessage', id: itemId, seq, text, streaming: false })
  }
  const last = [...turns.values()].at(-1)
  if (live?.text && last?.id === runId(id, live.turn) && last.completedAt == null &&
      !records.some(record => record?.event?.type === 'assistant/message' &&
        record.event.data?.turn === live.turn && record.event.data?.step === live.step &&
        record.event.seq > live.startedAfterSeq)) {
    last.items.push({
      id: id + ':attempt:' + live.attemptId,
      type: 'agentMessage', text: live.text, streaming: true,
    })
  }
  if ((running || live) && last && last.completedAt == null) last.status = 'inProgress'
  const history = [...turns.values()]
  const lastEventAt = records.at(-1)?.event?.time ?? 0
  for (const child of children) {
    if (olderPage && child.createdAt > lastEventAt) continue
    const turn = history.findLast((entry) => entry.startedAt * 1000 <= child.createdAt)
    if (!turn) continue
    const runState = child.row?.projections?.values?.mobilePushLifecycle
    const reason = runState?.lastTurnEnd?.reason
    const settled = !child.row?.running && reason
    const completedAtMs = settled ? child.row.updatedAt : undefined
    const item = {
      id: id + ':subagent:' + child.id,
      type: 'providerSubagent',
      title: child.label || child.name,
      output: childResults.get(child.id),
      status: settled ? terminalStatus(reason) : child.row?.running ? 'inProgress' : 'idle',
      at: new Date(completedAtMs ?? child.createdAt).toISOString(),
      startedAtMs: child.createdAt,
      completedAtMs,
    }
    const nextTime = records.find((record) => record?.event?.time >= child.createdAt)?.event.seq
    const index = turn.items.findIndex((entry) => entry.seq >= nextTime)
    if (index < 0) turn.items.push(item)
    else turn.items.splice(index, 0, item)
  }
  return history
}

function followSession(client, id, notify, invalidate) {
  let live, close, stopped = false
  const address = { kind: 'session', sessionId: sessionId(id) }
  return {
    live: () => live && { ...live },
    connect() {
      if (close || stopped) return
      close = client.follow({ address, assistantStream: true, maxMessages: 1 }, item => {
        if (item.type === 'snapshot') {
          const attempt = item.assistantStream?.activeAttempt
          live = attempt && {
            attemptId: attempt.attemptId, turn: attempt.turn, step: attempt.step,
            startedAfterSeq: attempt.startedAfterSeq,
            text: attempt.stream.flatMap(entry => entry.texts ??
              (entry.chunk?.type === 'text-delta' ? [entry.chunk.text] : [])).join(''),
          }
        } else if (item.type === 'assistant-stream') {
          const frame = item.frame
          if (frame.type === 'start') live = {
            attemptId: frame.attemptId, turn: frame.turn, step: frame.step,
            startedAfterSeq: frame.startedAfterSeq, text: '',
          }
          else if (frame.attemptId !== live?.attemptId) return
          else if (frame.type === 'end') live = null
          else if (frame.chunk?.type === 'text-delta') live.text += frame.chunk.text
          else return
        } else if (item.type === 'event') {
          if (!['user/message', 'assistant/message', 'turn/start', 'turn/end', 'agent/inbox/spliced', 'subagent/catalog',
            'tool/call', 'tool/result', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch'].includes(item.event.type)) return
          if (item.event.type === 'assistant/message') live = null
          invalidate()
        }
        notify(item.type === 'event' &&
          ['turn/start', 'turn/end', 'agent/inbox/spliced'].includes(item.event.type))
      }, () => {
        close = null
        live = null
        if (!stopped) notify()
      })
    },
    stop() {
      stopped = true
      close?.()
    },
  }
}

function workspaceNavigation(client) {
  let value, close, ready
  let retryAfter = 0
  function update(frame) {
    if (frame.type === 'baseline' || frame.type === 'replace') {
      value = {
        archived: frame.value.archivedSessionIds,
        pinned: frame.value.pinnedSessionIds,
      }
    } else if (value && frame.type === 'archived') value.archived = frame.archivedSessionIds
    else if (value && frame.type === 'pinned') value.pinned = frame.pinnedSessionIds
  }
  return {
    async read() {
      if (!close && Date.now() >= retryAfter) {
        ready = new Promise(resolve => {
          const finish = () => { clearTimeout(timer); resolve() }
          const timer = setTimeout(() => close?.(), 1500)
          close = client.followWorkspace(frame => {
            update(frame)
            if (value) finish()
          }, () => {
            close = null
            retryAfter = Date.now() + 5000
            finish()
          })
        })
      }
      if (!value) await ready
      return value
    },
  }
}

export function harnessConversations(client) {
  let rows
  let pending
  let refreshedAt = 0
  const terminalTurns = new Map()
  const navigation = client.followWorkspace ? workspaceNavigation(client) : null
  const lastProjected = new Map()
  const interactions = client.followInteractions ? harnessInteractions(client) : null
  let modelCatalog, modelCatalogRead, catalogUpdatedAt = 0, catalogAvailable = false

  async function shellTurn(row, timingNeeded) {
    const snapshotTurn = lastTurn([], row)
    if (!row.running && !timingNeeded && snapshotTurn) return { turn: snapshotTurn, waiting: false }
    const cached = terminalTurns.get(row.sessionId)
    const version = row.updatedAt + ':' + row.projections?.asOfSeq
    if (!row.running && cached?.version === version) return { turn: cached.turn, waiting: false }
    const address = { kind: 'session', sessionId: row.sessionId }
    const [history, state] = await Promise.all([
      client.events({ address, maxMessages: 24, turnWindow: { minMessages: 1, minTurns: 1 } })
        .catch(() => null),
      row.running ? client.state({ sessionId: row.sessionId }).catch(() => null) : null,
    ])
    const turn = lastTurn(history?.records ?? [], row)
    if (!row.running && history) {
      terminalTurns.set(row.sessionId, { version, turn })
      if (terminalTurns.size > 512) terminalTurns.delete(terminalTurns.keys().next().value)
    }
    return { turn, waiting: state?.pendingInput?.length > 0 }
  }

  async function list() {
    if (rows && Date.now() - refreshedAt < 1000) return rows
    pending ??= client.list().then(items => {
      refreshedAt = Date.now()
      return rows = (Array.isArray(items) ? items : []).filter(row => row && typeof row === 'object' &&
        row.formatStatus !== 'migration-required' && row.cwd &&
        typeof row.sessionId === 'string' && Number.isFinite(row.updatedAt))
    }).finally(() => { pending = null })
    return pending
  }

  return {
    async workspaceForThread(id) {
      return (await list()).find(row => row.sessionId === sessionId(id) && row.origin !== 'subagent')?.cwd
    },
    follow(id, notify) {
      const history = followSession(client, id, notify, () => { refreshedAt = 0 })
      const unwatch = interactions?.watch(id, notify)
      return {
        live: history.live,
        connect() { history.connect(); interactions?.connect() },
        stop() { history.stop(); unwatch?.() },
      }
    },
    async providerInfo(refresh = false) {
      if (refresh || Date.now() - catalogUpdatedAt >= (catalogAvailable ? 60_000 : 5_000)) {
        modelCatalogRead ??= client.modelCatalog().then(catalog => {
          catalogUpdatedAt = Date.now()
          modelCatalog = catalog
          catalogAvailable = true
        }).catch(() => {
          catalogUpdatedAt = Date.now()
          catalogAvailable = false
        })
          .finally(() => { modelCatalogRead = null })
        await modelCatalogRead
      }
      const groups = modelCatalog?.groups ?? []
      const selected = modelCatalog?.default
      return {
        instanceId: 'dsh', driver: 'dsh', displayName: 'DeepSeek Harness',
        enabled: true, installed: true, version: null, status: catalogAvailable ? 'ready' : 'error',
        auth: { status: 'unknown' }, checkedAt: new Date(catalogUpdatedAt).toISOString(),
        subProviders: groups.map(group => ({ name: group.name })),
        models: groups.flatMap(group => group.models.map(model => ({
          slug: modelSlug(group.id, model.id),
          name: model.name,
          subProvider: group.name,
          isCustom: false,
          isDefault: selected?.provider === group.id && selected?.model === model.id,
          capabilities: model.reasoning ? { optionDescriptors: [{
            id: 'reasoning', label: 'Reasoning', role: 'reasoning', type: 'select',
            options: model.reasoning.efforts.map(effort => ({
              id: effort.id, label: effort.name, isDefault: effort.id === model.reasoning.defaultEffort,
            })),
          }] } : null,
        }))),
      }
    },
    async merge(snapshotPromise, archived = false) {
      // Retain the last good catalog across a temporary Harness outage.
      const projectSessions = async () => {
        let available = true
        const [listed, workspace] = await Promise.all([
          list().catch(() => { available = false; return rows ?? [] }),
          navigation?.read(),
        ])
        // Without the workspace stream we cannot tell archived chats apart; reusing the
        // last good list beats showing archived sessions among the active ones.
        if (navigation && !workspace) return lastProjected.get(archived) ?? []
        const archivedIds = new Set(workspace?.archived)
        const pinned = new Map(workspace?.pinned?.map((id, index) => [id, index]))
        const activeChildren = new Map()
        for (const row of listed) {
          if (!row.running || row.origin !== 'subagent' || !row.parentSessionId) continue
          const children = activeChildren.get(row.parentSessionId) ?? new Set()
          children.add(row.sessionId)
          activeChildren.set(row.parentSessionId, children)
        }
        const sessions = listed
          .filter(row => row.origin !== 'subagent' && archivedIds.has(row.sessionId) === archived)
          .map(row => ({ row, queued: queuedPrompts(row.projections?.values) }))
          .filter(({ row, queued }) =>
            archived || pinned.has(row.sessionId) || !row.blank || row.running || queued.length > 0)
          .sort((a, b) => b.row.updatedAt - a.row.updatedAt)
        const projected = []
        for (let index = 0; index < sessions.length; index += 6) {
          projected.push(...await Promise.all(sessions.slice(index, index + 6).map(async ({ row, queued }, offset) => {
            const thread = threadWithModel(threadShell(sessionThread(row), archived), row)
            if (pinned.has(row.sessionId)) {
              thread.pinnedAt = thread.updatedAt
              thread.pinOrderKey = String(pinned.get(row.sessionId)).padStart(8, '0')
            }
            if (!available) thread.providerUnavailable = true
            else {
              const { turn, waiting } = await shellTurn(row, index + offset < 10)
              applyTurnSummary(thread, turn, waiting)
            }
            thread.pendingRuntimeRequest = interactions?.summary(thread.id) ?? null
            thread.queuedMessageCount = queued.length
            if (!archived && activeChildren.has(row.sessionId))
              thread.activeSubagentCount = activeChildren.get(row.sessionId).size
            if (!row.running && queued.length) {
              thread.latestRunId = queueRunId(queued[0])
              thread.status = 'queued'
              thread.latestRunStartedAt = null
              thread.latestRunCompletedAt = null
            }
            const lastPromptAt = row.projections?.values?.sessionListMetadata?.lastPromptAt
            thread.latestUserMessageAt = Number.isFinite(lastPromptAt) ? new Date(lastPromptAt).toISOString() : null
            return { thread, cwd: row.cwd }
          })))
        }
        lastProjected.set(archived, projected)
        return projected
      }
      const [snapshot, projected] = await Promise.all([snapshotPromise, projectSessions()])
      const projects = new Map()
      const threads = []
      for (const { thread, cwd } of projected) {
        threads.push(thread)
        if (!projects.has(thread.projectId)) projects.set(thread.projectId, {
          id: thread.projectId,
          title: basename(cwd) || '/',
          workspaceRoot: cwd,
          defaultModelSelection: null,
          scripts: [],
          createdAt: thread.createdAt,
          updatedAt: thread.updatedAt,
        })
      }
      return mergeShellCatalogs(snapshot, { threads, projects: [...projects.values()] })
    },
    async detail(id, { cursor, bounded, live } = {}) {
      const address = { kind: 'session', sessionId: sessionId(id) }
      const [sessions, page] = await Promise.all([
        list(),
        client.events({
          address, ...decodeCursor(cursor),
          maxMessages: bounded ? 24 : 50,
          turnWindow: { minMessages: 8, minTurns: 3 },
        }),
      ])
      const row = sessions.find(entry => entry.sessionId === address.sessionId && entry.origin !== 'subagent')
      if (!row) throw Error('Harness session unavailable')
      if (!Array.isArray(page.records) || !Number.isSafeInteger(page.cursor))
        throw Error('Invalid Harness history page')
      const projectedThread = sessionThread(row)
      const byChildId = new Map(sessions.filter(
        (session) => session.origin === 'subagent' && session.parentSessionId === row.sessionId,
      ).map((child) => [child.sessionId, child]))
      const children = (row.projections?.values?.subagentCatalog ?? []).filter(
        (child) => typeof child.id === 'string' && Number.isFinite(child.createdAt),
      ).map((child) => ({
        ...child,
        row: byChildId.get(child.id),
      }))
      const turns = historyTurns(id, page.records, !cursor && row.running, live, children, Boolean(cursor))
      if (turns.length && !page.hasMore && !cursor) projectedThread.createdAt = turns[0].startedAt
      const queued = cursor ? [] : queuedPrompts(row.projections?.values)
      const projection = projectTurns(projectedThread, turns, queued, 'default')
      threadWithModel(projection.thread, row)
      for (const run of projection.runs) run.modelSelection = projection.thread.modelSelection
      if (!cursor) applyTurnSummary(projection.thread, lastTurn(page.records, row))
      projection.thread.latestUserMessageAt = projection.messages.findLast(m => m.role === 'user')?.createdAt ?? null
      const firstSeq = page.records.find((record) => Number.isSafeInteger(record?.event?.seq))?.event.seq
      const historyCursor = page.hasMore && Number.isSafeInteger(firstSeq) && firstSeq > 0
        ? page.cursor + ':' + firstSeq
        : null
      const snapshot = {
        snapshotSequence: nextSequence(), projection, historyCursor, hasMoreHistory: Boolean(historyCursor),
        latestLocalTurnOrdinal: latestOrdinal(projection),
      }
      return cursor ? snapshot : interactions?.project(snapshot) ?? snapshot
    },
    async prompt(id, requestId, text, mode = 'queue') {
      const result = await client.prompt({
        sessionId: sessionId(id), requestId, mode, content: [{ type: 'text', text }],
      })
      if (result?.accepted !== true) throw Error('Harness did not confirm the message')
    },
    async create(cwd, requestId) {
      const requestedId = 'session-' + requestId
      // DSH may mint a new identity when the requested Session already has a turn.
      refreshedAt = 0
      const previous = (await list()).find(row => row.sessionId === requestedId)
      if (previous) {
        if (previous.cwd !== cwd) throw Error('Harness chat request belongs to a different project')
        return threadId(previous.sessionId)
      }
      const result = await client.create({ cwd, sessionId: requestedId })
      if (typeof result?.sessionId !== 'string' || !result.sessionId) throw Error('Invalid Harness session ID')
      refreshedAt = 0
      return threadId(result.sessionId)
    },
    async dispatch(command, attachments) {
      const { threadId: id } = command
      if (command.type === 'thread.visit') return
      if (command.type === 'runtime-request.respond' && interactions) return interactions.respond(command)
      if (command.type === 'thread.model-selection.set') {
        const selection = command.modelSelection
        const providerInfo = await this.providerInfo()
        const model = providerInfo?.models.find(item => item.slug === selection?.model)
        if (selection?.instanceId !== 'dsh' || !model) throw Error('Harness model is unavailable')
        const separator = model.slug.indexOf('/')
        const provider = decodeURIComponent(model.slug.slice(0, separator))
        const reasoningEffort = selection.options?.find(option => option.id === 'reasoning')?.value
        await client.selectModel({
          sessionId: sessionId(id), provider, model: model.slug.slice(separator + 1),
          ...(typeof reasoningEffort === 'string' ? { reasoningEffort } : {}),
        })
        refreshedAt = 0
        return
      }
      const workspaceMutation = workspaceMutations.get(command.type)
      if (workspaceMutation) {
        await client[workspaceMutation]({ sessionId: sessionId(id) })
        refreshedAt = 0
        return
      }
      if (command.type === 'thread.metadata.update' && command.title?.trim()) {
        await client.rename({ sessionId: sessionId(id), title: command.title.trim() })
        refreshedAt = 0
        return
      }
      if (command.type === 'run.interrupt' || command.type === 'thread.stop') {
        refreshedAt = 0
        const { projection } = await this.detail(id, { bounded: true })
        const activeRunId = projection.thread.activeRunId
        if (!activeRunId || (command.runId && activeRunId !== command.runId)) return
        const result = await client.cancel({ sessionId: sessionId(id) })
        if (result?.accepted !== true) throw Error('Harness did not confirm the stop')
        refreshedAt = 0
        return
      }
      if (['queued-run.edit', 'queued-run.cancel', 'queued-message.promote-to-steer'].includes(command.type)) {
        const session = sessionId(id)
        const projections = await client.projections({ sessionId: session })
        const queued = queuedPrompts(projections?.values).find(item =>
          queueRunId(item) === (command.runId ?? command.queuedRunId))
        if (!queued) throw Error('The Harness queue item changed or has already started')
        let action
        if (command.type === 'queued-run.edit') {
          if (!queued.editable || command.attachments?.length || !command.text?.trim())
            throw Error('A text-only Harness queue item is required')
          action = { kind: 'edit', content: [{ type: 'text', text: command.text }] }
        } else if (command.type === 'queued-run.cancel') action = { kind: 'remove' }
        else action = { kind: 'steer' }
        const result = await client.updateQueue({ sessionId: session, itemId: queued.id, action })
        if (result?.accepted !== true) throw Error('Harness did not confirm the queue change')
        refreshedAt = 0
        return
      }
      if (command.type !== 'message.dispatch') throw Error('This operation is not available for Harness chats')
      const text = withAttachmentPaths(command.text, [...(attachments?.files ?? []), ...(attachments?.images ?? [])])
      if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
          command.deliveryIntent === 'restart' || !text?.trim())
        throw Error('This Harness connection cannot send this message')
      const steer = command.dispatchMode?.type === 'steer_active' || command.deliveryIntent === 'steer'
      await this.prompt(id, command.messageId, text, steer ? 'steer' : 'queue')
      refreshedAt = 0
    },
  }
}
