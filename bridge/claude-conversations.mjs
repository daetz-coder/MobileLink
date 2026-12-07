import { claudeGoCredential, claudeUsageReport } from './usage-accounts.mjs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'
import { claudePermissionRequests } from './claude-permissions.mjs'
import {
  applyRunSummary, bridgeProject, chatSeconds as seconds, chatTimestamp as timestamp, chatUuid as uuid,
  conversationTurn as turnFor, createBridgeSubscriptions, createBridgeThread, createSessionStore, dispatchBridgeCommand,
  messageBlocks as blocks, paginateDetail, parseLine as parse, queuePrompt,
  saveBridgeRow, selectBridgeModel, terminateChild, textOfBlocks as textOf,
} from './chat-bridge-core.mjs'

const prefix = 'claude:'
const driver = 'claudeAgent'
export const isClaudeThread = id => typeof id === 'string' && id.startsWith(prefix)
const sessionId = id => id.slice(prefix.length)
const runtimeModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']
const defaultRuntimeMode = 'full-access'
const permissionMode = {
  'approval-required': 'manual',
  'auto-accept-edits': 'acceptEdits',
  auto: 'auto',
  'full-access': 'bypassPermissions',
}
const model = { slug: 'default', name: 'Claude Code', isCustom: false, isDefault: true, capabilities: null }
const models = [model, ...['sonnet', 'opus', 'haiku'].map(slug => ({
  slug, name: slug[0].toUpperCase() + slug.slice(1), isCustom: false, isDefault: false,
  capabilities: slug === 'haiku' ? null : { optionDescriptors: [{
    id: 'reasoningEffort', label: 'Reasoning', role: 'reasoning', type: 'select',
    options: ['low', 'medium', 'high'].map(id => ({ id, label: id })),
  }] },
}))]

const effortLevels = new Set(['low', 'medium', 'high'])

function transcriptModel(requested, actual) {
  const value = String(requested || actual || '').toLowerCase()
  if (value.includes('opus')) return 'opus'
  if (value.includes('haiku')) return 'haiku'
  if (value.includes('sonnet')) return 'sonnet'
  return null
}

function transcriptEffort(row) {
  const value = row?.effort ?? row?.perTurnEffort ?? row?.message?.effort
  return effortLevels.has(value) ? value : null
}

function modelSupportsEffort(slug) {
  return Boolean(models.find(entry => entry.slug === slug)?.capabilities?.optionDescriptors?.[0]?.options?.length)
}

function userText(row) {
  if (row?.type !== 'user' || row.isSidechain || row.isCompactSummary || row.isVisibleInTranscriptOnly)
    return ''
  if (row.origin?.kind === 'peer' && typeof row.origin.body === 'string') return row.origin.body.trim()
  const text = textOf(blocks(row.message)).trim()
  if (/^<(?:local-command-caveat|command-name|local-command-stdout|local-command-stderr|system-reminder|task-notification)>/.test(text))
    return ''
  // Older transcripts record a cross-session message without its origin block.
  const peer = /^Another Claude session sent a message:\s*\n<cross-session-message[^>]*>\n?([\s\S]*?)\n?<\/cross-session-message>/.exec(text)
  if (peer) return peer[1].trim()
  return row.isMeta ? '' : text
}

// A message delivered through a session's inbox keeps the sender's id in its origin.
function userItemId(row) {
  const origin = row?.origin
  return origin?.kind === 'peer' && typeof origin.msg_id === 'string' && uuid.test(origin.msg_id)
    ? origin.msg_id
    : row.uuid
}

// Claude Code accepts a user message on a live session's inbox socket in this
// shape; the envelope is what the running session parses as a cross-session
// message. Escaping the closing tag keeps the receiver's re-serialization check
// passing for message text that contains it.
function peerFrame(text, requestId, fromMode) {
  const body = String(text).replace(/<\/cross-session-message/gi, tag => '<\\' + tag.slice(1))
  const mode = fromMode ? ` from-mode="${fromMode}"` : ''
  return {
    msgV: 1, msg_id: requestId, type: 'user', priority: 'next', from: 'bridge:mobilelink',
    message: {
      role: 'user',
      content: `<cross-session-message from="bridge:mobilelink" from-name="MobileLink"${mode}>\n${body}\n</cross-session-message>`,
    },
    ...(fromMode ? { pass: fromMode } : {}),
  }
}

export function postPeerMessage(live, frame) {
  return new Promise((resolve, reject) => {
    const socket = connect(live.messagingSocketPath)
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        socket.destroy()
        reject(error)
        return
      }
      setTimeout(() => socket.destroy(), 500).unref?.()
      resolve()
    }
    const timer = setTimeout(() => finish(Error('The desktop Claude session did not accept the message')), 8000)
    timer.unref?.()
    socket.once('error', finish)
    socket.once('connect', () => {
      try {
        if (live.peerToken) socket.write(JSON.stringify({ type: 'auth', token: live.peerToken }) + '\n')
        socket.write(JSON.stringify(frame) + '\n', () => finish())
      } catch (error) {
        finish(error)
      }
    })
  })
}

const turnItemIds = new WeakMap()

function appendRow(turn, row, calls) {
  if (!row || row.isSidechain) return
  const at = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : timestamp()
  const notice = row.type === 'user' ? textOf(blocks(row.message)).trim() : ''
  if (notice.startsWith('<task-notification>') || row.subtype === 'task_notification') {
    const item = calls.get(row.tool_use_id ?? /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(notice)?.[1])
    const status = row.status ?? /<status>([^<]+)<\/status>/.exec(notice)?.[1]
    if (item?.type === 'providerSubagent' && ['completed', 'failed', 'stopped'].includes(status)) {
      item.status = status === 'stopped' ? 'interrupted' : status
      item.output = (row.summary ?? /<summary>([\s\S]*?)<\/summary>/.exec(notice)?.[1] ?? '').slice(0, 16000)
      item.at = at
      item.completedAtMs = Date.parse(at)
    }
    return
  }
  if (typeof row.uuid !== 'string' || !['user', 'assistant'].includes(row.type)) return
  const key = 'claude-item:' + row.uuid
  let seenIds = turnItemIds.get(turn)
  if (!seenIds) {
    seenIds = new Set(turn.items.map(item => item.id))
    turnItemIds.set(turn, seenIds)
  }
  for (const [index, block] of blocks(row.message).entries()) {
    const id = key + ':' + index
    if (row.type === 'assistant' && block.type === 'text' && block.text) {
      if (!seenIds.has(id)) {
        seenIds.add(id)
        turn.items.push({ type: 'agentMessage', id, text: block.text, streaming: false, at })
      }
    }
    if (row.type === 'assistant' && block.type === 'tool_use' && !calls.has(block.id)) {
      const subagent = block.name === 'Agent' ||
        (block.name === 'Task' && typeof block.input?.prompt === 'string')
      const item = {
        type: subagent ? 'providerSubagent'
          : block.name === 'Bash' && typeof block.input?.command === 'string' ? 'commandExecution' : 'claudeTool',
        id, tool: block.name, arguments: block.input, command: block.input?.command,
        output: '', aggregatedOutput: '', status: 'inProgress', at,
        ...(subagent ? {
          title: block.input?.description ?? block.input?.subagent_type,
          prompt: block.input?.prompt, model: block.input?.model, startedAtMs: Date.parse(at),
        } : {}),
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
        if (item.type === 'providerSubagent') {
          const result = row.toolUseResult
          if (typeof result?.resolvedModel === 'string') item.model = result.resolvedModel
          if (!block.is_error && result?.status === 'async_launched') item.status = 'inProgress'
          item.at = at
          if (item.status !== 'inProgress') item.completedAtMs = Date.parse(at)
        }
      }
    }
  }
}

async function readTurns(path, id) {
  if (!path) return []
  const input = createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })
  const lines = createInterface({ input, crlfDelay: Infinity })
  const turns = []
  const calls = new Map()
  for await (const line of lines) {
    const row = parse(line)
    if (!row || row.sessionId !== sessionId(id) || !Number.isFinite(Date.parse(row.timestamp))) continue
    const text = userText(row)
    const itemId = userItemId(row)
    if (text && itemId) turns.push(turnFor(id, itemId, text, row.timestamp))
    const turn = turns.at(-1)
    if (!turn) continue
    appendRow(turn, row, calls)
    if (row.type === 'assistant' && !row.isSidechain) {
      turn.completedAt = seconds(row.timestamp)
      if (row.isApiErrorMessage) turn.status = 'failed'
    }
  }
  return turns
}

async function readSession(path, id, info, wantedId) {
  const input = createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let first, recent, title, result, resultText, detectedModel, detectedEffort, permissionMode, seen = false
  for await (const line of lines) {
    const row = parse(line)
    if (row?.sessionId !== id || row.isSidechain) continue
    if (row.type === 'custom-title' && row.customTitle) title = row.customTitle
    if (!Number.isFinite(Date.parse(row.timestamp))) continue
    if (typeof row.permissionMode === 'string') permissionMode = row.permissionMode
    if (row.type === 'assistant') {
      const model = transcriptModel(row.requestedModel, row.message?.model)
      if (model) detectedModel = model
      const effort = transcriptEffort(row)
      if (effort) detectedEffort = effort
    }
    if (row.type === 'user' && userText(row) && userItemId(row)) {
      if (wantedId !== undefined && userItemId(row) === wantedId) seen = true
      if (!first && typeof row.cwd === 'string' && isAbsolute(row.cwd)) first = row
      recent = row
      result = null
    } else if (recent && row.type === 'assistant') {
      const reason = row.message?.stop_reason
      if (row.isApiErrorMessage || ['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(reason)) {
        result = { completedAt: row.timestamp, status: row.isApiErrorMessage ? 'failed' : 'completed' }
        resultText = textOf(blocks(row.message))
      }
    }
  }
  if (!first) return null
  return {
    path, cwd: first.cwd, title: title || userText(first).trim().replace(/\s+/g, ' ').slice(0, 120),
    createdAt: seconds(first.timestamp), updatedAt: info.mtimeMs / 1000,
    latestUserMessageAt: recent.timestamp, latestUserMessageId: userItemId(recent),
    branch: first.gitBranch, result, resultText, detectedModel, detectedEffort, permissionMode, seen,
  }
}

export async function loadClaudeConversations(state, {
  home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  configuredBinary = (process.env.MOBILELINK_CLAUDE_BIN ?? process.env.MOBILECODEX_CLAUDE_BIN),
  launch = spawn,
  postPeer = postPeerMessage,
} = {}) {
  const paths = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(':')]
  const candidates = (configuredBinary ? [configuredBinary] : paths.filter(isAbsolute).map(dir => join(dir, 'claude')))
    .filter(isAbsolute)
  const checks = await Promise.all(
    candidates.map(async candidate => (
      await stat(candidate).then(info => info.isFile(), () => false) &&
      await access(candidate, constants.X_OK).then(() => true, () => false)
    ) ? candidate : null),
  )
  const binary = checks.find(Boolean)
  if (!binary) return null

  const directory = join(state, 'claude')
  let revision = 0
  const store = createSessionStore({
    directory, prefix, isId: id => uuid.test(id), onSave: () => { revision++ },
  })
  const overrides = store.overrides
  const { notify, follow, onCatalogChange } = createBridgeSubscriptions()
  const active = new Map()
  const delegatedRuns = new Map()
  const waitingForLive = new Map()
  const followers = new Map()
  const watchRefs = new Map()
  const metadata = new Map()
  const histories = new Map()
  let sessions = new Map(), indexedAt = -Infinity, indexing

  function processAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
  }

  // A session that is open in the desktop app (or another live process) keeps its
  // own inbox socket. Matching that record lets the phone deliver into the running
  // session instead of appending to its transcript from a second process.
  async function liveInbox(id, { idleOnly = true } = {}) {
    if (process.platform === 'win32') return null
    const directory = join(home, 'sessions')
    const files = await readdir(directory).catch(() => [])
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      let record
      try { record = parse(await readFile(join(directory, name), 'utf8')) } catch { continue }
      if (!record || record.sessionId !== sessionId(id) || !record.messagingSocketPath) continue
      if (idleOnly && record.status !== 'idle') continue
      if (!processAlive(record.pid)) continue
      const socket = await stat(record.messagingSocketPath).catch(() => null)
      if (!socket?.isSocket()) continue
      const keyFile = files.find(file => file.startsWith(record.pid + '.') && file.endsWith('.key'))
      let peerToken
      if (keyFile) {
        try { peerToken = parse(await readFile(join(directory, keyFile), 'utf8'))?.peerToken } catch {}
      }
      return { ...record, peerToken, recordPath: join(directory, name) }
    }
    return null
  }

  function canDelegate(row) {
    // The inbox turn runs under the desktop session's own permission handling, and any
    // prompts it raises go to the desktop, not the phone. Only approve-from-phone turns
    // stay on the resume path; every other mode (including the default/plan modes the
    // transcript records) delegates so a live desktop session never races a second
    // process writing the same transcript.
    return Boolean(row) && row.runtimeMode !== 'approval-required'
  }

  function delegatedFromMode(row) {
    return row?.runtimeMode === 'full-access' && row?.permissionMode === 'bypassPermissions'
      ? 'bypass'
      : 'prompting'
  }

  function delegatedText(job) {
    if (!job.images?.length) return job.text
    return withAttachmentPaths(job.text, job.images.map((image, index) => ({
      name: image.name ?? `image-${index + 1}`,
      path: image.path,
    })))
  }

  async function deliverNext(id) {
    if (active.has(id)) return
    const row = session(id)
    if (!row) return
    const queue = row.data?.queue ?? []
    if (!queue.length || row.data.held || row.data.last?.status === 'running') return
    return start(id)
  }

  function waitForLive(id) {
    if (waitingForLive.has(id)) return
    const timer = setTimeout(() => {
      waitingForLive.delete(id)
      kick(id)
    }, 1500)
    timer.unref?.()
    waitingForLive.set(id, timer)
  }

  async function delegateStart(id, live) {
    const row = session(id)
    if (!row) return
    const queue = row.data?.queue ?? []
    const [next, ...rest] = queue
    if (!next || row.data.held || row.data.last?.status === 'running' || active.has(id)) return
    if (!canDelegate(row)) return start(id)
    const job = { ...next, at: timestamp(), status: 'running', delegated: true }
    delegatedRuns.set(id, job.id)
    update(id, row, { queue: rest, last: job })
    try {
      await postPeer(live, peerFrame(delegatedText(job), job.id, delegatedFromMode(row)))
    } catch {
      update(id, session(id), { queue: [next, ...rest], last: row.data?.last ?? null })
      delegatedRuns.delete(id)
      return start(id)
    }
    revision++
    notify(id, true)
    void watchDelegated(id, job, row.path, live)
      .finally(() => { if (delegatedRuns.get(id) === job.id) delegatedRuns.delete(id) })
  }

  async function watchDelegated(id, job, path, live) {
    const startedAt = Date.parse(job.at)
    let version = ''
    let idle = 0
    let missing = 0
    let quiet = 0
    const deadline = Date.now() + 2 * 60 * 60 * 1000
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 700))
      if (session(id)?.data?.last?.id !== job.id) return
      let record
      try { record = parse(await readFile(live.recordPath, 'utf8')) } catch { record = null }
      if (record) {
        missing = 0
        idle = record.status === 'idle' ? idle + 1 : 0
      } else {
        missing++
      }
      let info
      if (path) {
        info = await stat(path).catch(() => null)
        if (info) {
          const next = info.mtimeMs + ':' + info.size + ':' + info.ino
          if (next !== version) {
            version = next
            quiet = 0
            revision++
            notify(id, true)
          } else {
            quiet++
          }
        }
      }
      const gone = missing >= 3 || (record && !processAlive(record.pid))
      if (gone) {
        const read = path && info ? await readSession(path, sessionId(id), info, job.id).catch(() => null) : null
        const ended = read?.seen && read.result && Date.parse(read.result.completedAt) >= startedAt - 2000
        return finishDelegated(id, job, ended ? read.result.status : read?.seen ? 'interrupted' : 'failed',
          ended ? read.resultText : read?.seen ? null : 'The desktop Claude session did not accept the message')
      }
      if (idle >= 2 && path && info) {
        const read = await readSession(path, sessionId(id), info, job.id).catch(() => null)
        if (read?.seen && read.result && Date.parse(read.result.completedAt) >= startedAt - 2000)
          return finishDelegated(id, job, read.result.status, read.resultText)
        // A turn can end without a terminal stop_reason; an idle, quiet session is done.
        if (quiet >= 15) return finishDelegated(id, job, read?.seen ? 'completed' : 'failed',
          read?.seen ? (read.resultText ?? null) : 'The desktop Claude session did not accept the message')
      }
    }
    return finishDelegated(id, job, 'interrupted', null)
  }

  async function finishDelegated(id, job, status, text) {
    await index(true)
    const row = session(id)
    if (!row) return
    const error = status === 'failed'
      ? (typeof text === 'string' && text.slice(0, 500)) || 'Claude Code failed to respond. Check the Mac Claude Code login and workspace.'
      : null
    try {
      update(id, row, { held: status !== 'completed', last: { ...job, status, endedAt: timestamp(), error } })
    } finally {
      revision++
      notify(id, true)
    }
    if (status === 'completed') kick(id)
  }

  async function index(force = false) {
    if (!force && Date.now() - indexedAt < 3000) return sessions
    indexing ??= (async () => {
      const root = join(home, 'projects')
      const folders = await readdir(root, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      const paths = (await Promise.all(folders.filter(folder => folder.isDirectory()).map(async folder => {
        const directory = join(root, folder.name)
        const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
        return files.filter(file => file.isFile() && file.name.endsWith('.jsonl') && uuid.test(file.name.slice(0, -6)))
          .map(file => ({ path: join(directory, file.name), id: file.name.slice(0, -6) }))
      }))).flat()
      const next = new Map()
      const seen = new Set(paths.map(file => file.path))
      for (const path of metadata.keys()) if (!seen.has(path)) {
        metadata.delete(path)
        histories.delete(path)
      }
      for (let offset = 0; offset < paths.length; offset += 16) {
        await Promise.all(paths.slice(offset, offset + 16).map(async ({ path, id }) => {
          try {
            const info = await stat(path)
            if (!info.isFile()) return
            const version = info.mtimeMs + ':' + info.size + ':' + info.ino
            let cached = metadata.get(path)
            if (cached?.version !== version) {
              cached = { version, row: await readSession(path, id, info) }
              metadata.set(path, cached)
            }
            const previous = next.get(prefix + id)
            if (cached.row && (!previous || previous.updatedAt < cached.row.updatedAt)) next.set(prefix + id, cached.row)
          } catch (error) {
            if (!['ENOENT', 'ELOOP', 'EACCES'].includes(error.code)) throw error
          }
        }))
      }
      indexedAt = Date.now()
      sessions = next
      return sessions
    })().finally(() => { indexing = undefined })
    return indexing
  }

  function session(id) {
    if (!isClaudeThread(id) || !uuid.test(sessionId(id))) return null
    const log = sessions.get(id)
    let data = overrides.get(id)
    // A delegated turn has no child process to recover: after a bridge restart its
    // last run is treated as interrupted instead of running forever.
    if (data?.last?.delegated && data.last.status === 'running' && delegatedRuns.get(id) !== data.last.id)
      data = { ...data, last: { ...data.last, status: 'interrupted' } }
    if (!log && !data) return null
    const detectedModel = log?.detectedModel ?? null
    const chosenModel = data?.model ?? detectedModel ?? model.slug
    const reasoningEffort = data?.effort ??
      (data?.model ? undefined : detectedModel && modelSupportsEffort(detectedModel) ? log?.detectedEffort : undefined)
    return {
      id, cwd: log?.cwd ?? data.cwd, path: log?.path,
      name: data?.title ?? log?.title ?? 'Claude Code',
      providerInstanceId: driver, model: chosenModel, reasoningEffort,
      runtimeMode: data?.runtimeMode ?? defaultRuntimeMode,
      createdAt: log?.createdAt ?? seconds(data.createdAt),
      updatedAt: Math.max(log?.updatedAt ?? 0, data ? seconds(data.updatedAt) : 0),
      gitInfo: { branch: log?.branch },
      latestUserMessageAt: log?.latestUserMessageAt ?? data?.last?.at ?? null,
      latestUserMessageId: log?.latestUserMessageId,
      permissionMode: log?.permissionMode ?? null,
      result: log?.result, data, running: active.get(id),
    }
  }
  async function lookup(id) {
    let row = session(id)
    if (!row?.path && !row?.running) {
      await index()
      row = session(id)
    }
    if (!row) throw Error('Claude Code session is unavailable')
    return row
  }
  function applySummary(thread, row) {
    thread.runtimeMode = row.runtimeMode ?? defaultRuntimeMode
    applyRunSummary(thread, row, { activeSubagents: row.running?.activeSubagentCount ?? 0 })
    if (!row.running && !delegatedRuns.has(row.id) && followers.get(row.id)?.busy &&
        row.latestUserMessageId && row.latestUserMessageId !== row.data?.last?.id) {
      thread.latestRunId = row.id + ':run:' + row.latestUserMessageId
      thread.activeRunId = thread.latestRunId
      thread.latestRunStartedAt = row.latestUserMessageAt
      thread.latestRunCompletedAt = null
      thread.status = 'running'
    }
  }
  async function catalog(archived = false) {
    await index()
    const threads = [], projects = new Map()
    for (const id of new Set([...sessions.keys(), ...overrides.keys()])) {
      const row = session(id)
      if (Boolean(row.data?.archivedAt) !== archived) continue
      if (!row.path && !row.data?.last && !row.data?.queue.length) continue
      const thread = threadShell(row)
      applySummary(thread, row)
      threads.push(thread)
      bridgeProject(projects, thread, row.cwd)
    }
    return { threads, projects: [...projects.values()] }
  }

  function update(id, row, changes) {
    saveBridgeRow({ store, overrides, notify, timestamp }, id, row, changes)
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
    const running = { job, turn, partial: '', calls: new Map(), activeSubagentCount: 0 }
    active.set(id, running)
    try { update(id, row, { queue, last: job }) }
    catch (error) { active.delete(id); throw error }
    let result, done, code, failed = false
    try {
      const content = job.images?.length ? [
        ...(job.text ? [{ type: 'text', text: job.text }] : []),
        ...await Promise.all(job.images.map(async ({ mimeType, path }) => ({
          type: 'image', source: { type: 'base64', media_type: mimeType, data: await readFile(path, 'base64') },
        }))),
      ] : job.text
      const env = { ...process.env }
      if (home !== join(homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = home
      const runtimeMode = row.data?.runtimeMode ?? defaultRuntimeMode
      const chosenModel = row.data?.model ?? null
      const modelArg = chosenModel ?? (row.model !== model.slug ? row.model : null)
      const effortArg = row.data?.effort ?? (chosenModel ? null : row.reasoningEffort)
      const child = launch(binary, [
        '-p', '--permission-mode', permissionMode[runtimeMode] ?? 'manual', '--permission-prompt-tool=stdio',
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--include-partial-messages', row.path ? '--resume' : '--session-id', sessionId(id),
        ...(modelArg ? ['--model', modelArg] : []),
        ...(effortArg ? ['--effort', effortArg] : []),
      ], { cwd: row.cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
      running.child = child
      running.terminate = () => terminateChild(child)
      running.permissions = claudePermissionRequests(id, turn.id, child.stdin)
      child.stdin.on('error', () => {})
      done = new Promise(resolve => {
        let settled = false
        const finish = (exitCode) => { if (!settled) { settled = true; resolve(exitCode) } }
        child.once('error', () => { failed = true; finish(1) })
        child.once('close', finish)
      })
      const initializeId = randomUUID()
      const initializeTimeout = setTimeout(() => terminateChild(child), 10_000)
      try {
        child.stdin.write(JSON.stringify({
          type: 'control_request', request_id: initializeId, request: { subtype: 'initialize' },
        }) + '\n')
        for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
          const event = parse(line)
          if (!event) continue
          if (event.type === 'control_response' && event.response?.request_id === initializeId) {
            if (event.response.subtype !== 'success') throw Error('Claude Code could not initialize permissions')
            clearTimeout(initializeTimeout)
            child.stdin.write(JSON.stringify({
              type: 'user', uuid: job.id, message: { role: 'user', content }, parent_tool_use_id: null,
            }) + '\n')
            continue
          }
          if (running.permissions.observe(event)) {
            revision++
            notify(id, true)
            continue
          }
          let shellChanged = false
          if (event.type === 'result') {
            result = event
            child.stdin.end()
          } else if (event.type === 'assistant' || event.type === 'user' || event.subtype === 'task_notification') {
            appendRow(turn, event, running.calls)
            const count = turn.items.filter(item => item.type === 'providerSubagent' && item.status === 'inProgress').length
            if (count !== running.activeSubagentCount) {
              running.activeSubagentCount = count
              shellChanged = true
              revision++
            }
            if (event.type === 'assistant' && textOf(blocks(event.message))) running.partial = ''
          } else if (event.event?.delta?.type === 'text_delta') running.partial += event.event.delta.text
          else continue
          notify(id, shellChanged)
        }
      } finally {
        clearTimeout(initializeTimeout)
      }
    } catch {
      failed = true
      running.terminate?.()
    } finally {
      code = await done
    }
    const status = running.stopping ? 'interrupted' : !failed && code === 0 && result && !result.is_error ? 'completed' : 'failed'
    const error = status === 'failed'
      ? (typeof result?.result === 'string' && result.result.slice(0, 500)) || 'Claude Code failed to respond. Check the Mac Claude Code login and workspace.'
      : null
    try {
      await index(true)
      update(id, row, { held: status !== 'completed', last: { ...job, status, endedAt: timestamp(), error } })
    } finally {
      active.delete(id)
      revision++
      notify(id, true)
    }
    if (status === 'completed') kick(id)
  }
  function kick(id) {
    void deliverNext(id).catch(error => console.error('Claude Code bridge:', error.code ?? error.name))
  }
  async function prompt(id, requestId, text, images = []) {
    return queuePrompt({ lookup, session, update, kick }, id, requestId, text, images)
  }

  function startWatching(id) {
    if (followers.has(id)) return
    let version = ''
    let busy = false
    let checking = false
    const entry = {
      busy: false,
      timer: null,
      stop() {
        clearInterval(entry.timer)
        followers.delete(id)
      },
    }
    const check = async () => {
      if (checking || active.has(id) || delegatedRuns.has(id)) return
      checking = true
      try {
        let row = session(id)
        if (!row?.path) {
          await index(true).catch(() => {})
          row = session(id)
        }
        let changed = false
        if (row?.path) {
          const info = await stat(row.path).catch(() => null)
          if (info) {
            const next = info.mtimeMs + ':' + info.size + ':' + info.ino
            if (version && next !== version) {
              changed = true
              await index(true).catch(() => {})
            }
            version = next
          }
        }
        const live = await liveInbox(id, { idleOnly: false }).catch(() => null)
        const nextBusy = Boolean(live && live.status !== 'idle')
        if (nextBusy !== busy) {
          busy = nextBusy
          entry.busy = nextBusy
          changed = true
        }
        if (changed) {
          revision++
          notify(id, true)
        }
      } finally {
        checking = false
      }
    }
    followers.set(id, entry)
    void check()
    entry.timer = setInterval(() => { void check() }, 1000)
    entry.timer.unref?.()
  }

  function followThread(id, listener) {
    const subscription = follow(id, listener)
    const token = {}
    let stopped = false
    return {
      connect() {
        if (stopped) return
        let refs = watchRefs.get(id)
        if (!refs) {
          refs = new Set()
          watchRefs.set(id, refs)
        }
        refs.add(token)
        startWatching(id)
        subscription.connect()
      },
      stop() {
        stopped = true
        subscription.stop()
        const refs = watchRefs.get(id)
        if (refs) {
          refs.delete(token)
          if (!refs.size) {
            watchRefs.delete(id)
            followers.get(id)?.stop()
          }
        }
      },
    }
  }

  return {
    catalog,
    revision: () => revision,
    onCatalogChange,
    async workspaceForThread(id) { return (await lookup(id)).cwd },
    follow: followThread,
    usageReport: () => claudeUsageReport(binary, home),
    goCredential: () => claudeGoCredential(home),
    providerInfo: () => ({
      instanceId: driver, driver, displayName: 'Claude Code', enabled: true, installed: true,
      version: null, status: 'ready', auth: { status: 'unknown' }, checkedAt: timestamp(), models,
      supportedRuntimeModes: runtimeModes,
    }),
    async create(cwd, requestId, selection = {}) {
      return createBridgeThread({
        cwd, requestId, selection, prefix, label: 'Claude Code', session, save: store.save,
        defaultSlug: model.slug, index,
      })
    },
    prompt,
    async detail(id, { bounded, cursor } = {}) {
      const row = await lookup(id)
      // A desktop session may have moved into a new log since the catalog was loaded.
      await index()
      const current = session(id) ?? row
      const running = current.running
      const job = running?.job ?? current.data?.last
      let history = []
      if (current.path) {
        const info = await stat(current.path).catch((error) => {
          if (error.code === 'ENOENT') return null
          throw error
        })
        if (info) {
          const version = info.mtimeMs + ':' + info.size + ':' + info.ino
          let entry = histories.get(current.path)
          if (entry?.version !== version) {
            const next = { version, read: null }
            next.read = readTurns(current.path, id).catch((error) => {
              if (histories.get(current.path) === next) histories.delete(current.path)
              throw error
            })
            entry = next
            histories.delete(current.path)
            histories.set(current.path, entry)
            if (histories.size > 32) histories.delete(histories.keys().next().value)
          }
          try { history = await entry.read }
          catch (error) { if (error.code !== 'ENOENT') throw error }
        }
      }
      const turns = [...history]
      if (job) {
        const fallback = turnFor(id, job.id, job.text, job.at)
        const recorded = turns.find(turn => turn.id === fallback.id)
        const turn = recorded ?? fallback
        if (running) {
          const live = { ...running.turn, items: [...running.turn.items] }
          if (running.partial) live.items.push({ type: 'agentMessage', id: id + ':stream', text: running.partial, streaming: true })
          if (recorded) turns.splice(turns.indexOf(recorded), 1, live)
          else turns.push(live)
        } else if (job.delegated && job.status === 'running') {
          // The running desktop session owns this turn; its transcript is the stream.
          const live = { ...turn, status: 'inProgress', completedAt: null }
          if (recorded) turns.splice(turns.indexOf(recorded), 1, live)
          else turns.push(live)
        } else {
          const settled = { ...turn, status: job.status === 'running' ? 'interrupted' : job.status,
            completedAt: job.endedAt ? seconds(job.endedAt) : turn.completedAt }
          if (recorded) turns.splice(turns.indexOf(recorded), 1, settled)
          else turns.push(settled)
        }
      }
      if (!running && !delegatedRuns.has(id) && followers.get(id)?.busy && turns.length > 0 &&
          current.latestUserMessageId && current.latestUserMessageId !== current.data?.last?.id) {
        const lastTurn = turns.at(-1)
        if (lastTurn.id === id + ':run:' + current.latestUserMessageId) {
          turns[turns.length - 1] = { ...lastTurn, status: 'inProgress', completedAt: null }
        }
      }
      return paginateDetail({ id, row: current, turns, running, job, modelSlug: model.slug,
        bounded, cursor, label: 'Claude Code', applySummary })
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      await lookup(id)
      const row = session(id)
      if ((command.type === 'thread.stop' || command.type === 'run.interrupt') &&
          row?.data?.last?.delegated && row.data.last.status === 'running' && !row.running)
        throw Error('This turn is running in the desktop Claude session; stop it there')
      if (dispatchBridgeCommand(command, {
        id, row, update, kick, label: 'Claude Code',
        touch: () => { revision++; notify(id, true) },
      })) return
      switch (command.type) {
        case 'thread.runtime-mode.set': {
          if (!runtimeModes.includes(command.runtimeMode))
            throw Error('That Claude Code runtime mode is unavailable')
          // A running turn keeps the mode it started with; the change lands on the next turn.
          return update(id, row, { runtimeMode: command.runtimeMode })
        }
        case 'thread.model-selection.set': {
          const { chosen, effort } = selectBridgeModel({
            models, selection: command.modelSelection, driver, label: 'Claude Code',
          })
          return update(id, row, { model: chosen.isDefault ? null : chosen.slug, effort: effort ?? null })
        }
        case 'message.dispatch':
          if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
              command.deliveryIntent === 'restart' || typeof command.text !== 'string' ||
              (!command.text.trim() && !attachments?.files.length && !attachments?.images.length) ||
              typeof command.messageId !== 'string' || !uuid.test(command.messageId))
            throw Error('This Claude Code connection cannot send this message')
          if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active')
            throw Error('Queue a follow-up to send it after the Claude Code turn')
          if (command.runtimeMode !== undefined) {
            if (!runtimeModes.includes(command.runtimeMode))
              throw Error('That Claude Code runtime mode is unavailable')
            if (command.runtimeMode !== row.runtimeMode) update(id, row, { runtimeMode: command.runtimeMode })
          }
          return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
      }
      throw Error('This operation is unavailable for Claude Code chats')
    },
  }
}
