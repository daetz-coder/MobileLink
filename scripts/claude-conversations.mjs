import { claudeGoCredential, claudeUsageReport } from './usage-accounts.mjs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, constants, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { nextSequence, projectTurns, queueRunId, threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'
import { claudePermissionRequests } from './claude-permissions.mjs'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const prefix = 'claude:'
const driver = 'claudeAgent'
export const isClaudeThread = id => typeof id === 'string' && id.startsWith(prefix)
const sessionId = id => id.slice(prefix.length)
const timestamp = () => new Date().toISOString()
const seconds = value => Date.parse(value) / 1000
const model = { slug: 'default', name: 'Claude Code', isCustom: false, isDefault: true, capabilities: null }
const models = [model, ...['sonnet', 'opus', 'haiku'].map(slug => ({
  slug, name: slug[0].toUpperCase() + slug.slice(1), isCustom: false, isDefault: false,
  capabilities: slug === 'haiku' ? null : { optionDescriptors: [{
    id: 'reasoningEffort', label: 'Reasoning', role: 'reasoning', type: 'select',
    options: ['low', 'medium', 'high'].map(id => ({ id, label: id })),
  }] },
}))]

function parse(line) {
  try { return JSON.parse(line) } catch { return null }
}
function blocks(message) {
  if (typeof message?.content === 'string') return [{ type: 'text', text: message.content }]
  return Array.isArray(message?.content) ? message.content : []
}
function textOf(parts) {
  if (!Array.isArray(parts)) return ''
  return parts.filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text).join('\n')
}
function userText(row) {
  if (row?.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary || row.isVisibleInTranscriptOnly)
    return ''
  const text = textOf(blocks(row.message))
  return /^<(?:local-command-caveat|command-name|local-command-stdout|local-command-stderr|system-reminder|task-notification)>/.test(text.trim())
    ? '' : text
}
function turnFor(id, itemId, text, at) {
  return {
    id: id + ':run:' + itemId, startedAt: seconds(at), completedAt: seconds(at), status: 'completed',
    items: [{ type: 'userMessage', id: itemId, content: [{ type: 'text', text }] }],
  }
}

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
  for (const [index, block] of blocks(row.message).entries()) {
    const id = key + ':' + index
    if (row.type === 'assistant' && block.type === 'text' && block.text) {
      if (!turn.items.some(item => item.id === id)) turn.items.push({ type: 'agentMessage', id, text: block.text, streaming: false, at })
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
    if (text && typeof row.uuid === 'string') turns.push(turnFor(id, row.uuid, text, row.timestamp))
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

async function readSession(path, id, info) {
  const input = createReadStream(path, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })
  const lines = createInterface({ input, crlfDelay: Infinity })
  let first, recent, title, result
  for await (const line of lines) {
    const row = parse(line)
    if (row?.sessionId !== id || row.isSidechain) continue
    if (row.type === 'custom-title' && row.customTitle) title = row.customTitle
    if (!Number.isFinite(Date.parse(row.timestamp))) continue
    if (row.type === 'user' && userText(row) && typeof row.uuid === 'string') {
      if (!first && typeof row.cwd === 'string' && isAbsolute(row.cwd)) first = row
      recent = row
      result = null
    } else if (recent && row.type === 'assistant') {
      const reason = row.message?.stop_reason
      if (row.isApiErrorMessage || ['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(reason)) {
        result = { completedAt: row.timestamp, status: row.isApiErrorMessage ? 'failed' : 'completed' }
      }
    }
  }
  if (!first) return null
  return {
    path, cwd: first.cwd, title: title || userText(first).trim().replace(/\s+/g, ' ').slice(0, 120),
    createdAt: seconds(first.timestamp), updatedAt: info.mtimeMs / 1000,
    latestUserMessageAt: recent.timestamp, latestUserMessageId: recent.uuid,
    branch: first.gitBranch, result,
  }
}

export async function loadClaudeConversations(state, {
  home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  configuredBinary = process.env.MOBILECODEX_CLAUDE_BIN,
  launch = spawn,
} = {}) {
  const paths = [join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH ?? '').split(':')]
  const candidates = configuredBinary ? [configuredBinary] : paths.filter(isAbsolute).map(dir => join(dir, 'claude'))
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

  const directory = join(state, 'claude')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const overrides = new Map()
  for (const file of readdirSync(directory, { withFileTypes: true })) {
    const id = file.name.slice(0, -5)
    if (!file.isFile() || !file.name.endsWith('.json') || !uuid.test(id)) continue
    const data = parse(readFileSync(join(directory, file.name), 'utf8'))
    if (data && typeof data.cwd === 'string' && isAbsolute(data.cwd) && Array.isArray(data.queue))
      overrides.set(prefix + id, data)
  }
  const active = new Map()
  const listeners = new Map()
  const catalogListeners = new Set()
  const metadata = new Map()
  const histories = new Map()
  let sessions = new Map(), indexedAt = -Infinity, indexing, revision = 0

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
    const data = overrides.get(id)
    if (!log && !data) return null
    return {
      id, cwd: log?.cwd ?? data.cwd, path: log?.path,
      name: data?.title ?? log?.title ?? 'Claude Code',
      providerInstanceId: driver, model: data?.model ?? model.slug, reasoningEffort: data?.effort,
      createdAt: log?.createdAt ?? seconds(data.createdAt),
      updatedAt: Math.max(log?.updatedAt ?? 0, data ? seconds(data.updatedAt) : 0),
      gitInfo: { branch: log?.branch },
      latestUserMessageAt: log?.latestUserMessageAt ?? data?.last?.at ?? null,
      latestUserMessageId: log?.latestUserMessageId,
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
    const job = row.running?.job ?? row.data?.last
    const queue = row.data?.queue ?? []
    thread.archivedAt = row.data?.archivedAt ?? null
    thread.pinnedAt = row.data?.pinnedAt ?? null
    thread.latestUserMessageAt = row.running?.job.at ?? row.latestUserMessageAt
    thread.queuedMessageCount = queue.length
    const subagents = row.running?.activeSubagentCount ?? 0
    if (!thread.archivedAt && subagents > 0) thread.activeSubagentCount = subagents
    if (!job || (!row.running && row.latestUserMessageId !== job.id &&
        seconds(row.latestUserMessageAt) > seconds(job.endedAt ?? job.at))) {
      if (row.result) {
        thread.latestRunId = row.id + ':run:' + row.latestUserMessageId
        thread.latestRunStartedAt = row.latestUserMessageAt
        thread.latestRunCompletedAt = row.result.completedAt
        thread.status = row.result.status
      }
      return
    }
    const run = turnFor(row.id, job.id, job.text, job.at).id
    thread.latestRunId = run
    thread.activeRunId = row.running ? run : null
    thread.pendingRuntimeRequest = row.running?.permissions?.summary() ?? null
    thread.latestRunStartedAt = job.at
    thread.latestRunCompletedAt = job.endedAt ?? null
    thread.status = row.running ? 'running' : job.status === 'running' ? 'interrupted' : job.status
    thread.lastError = job.error ?? null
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
      if (!projects.has(thread.projectId)) projects.set(thread.projectId, {
        id: thread.projectId, title: basename(row.cwd) || '/', workspaceRoot: row.cwd,
        defaultModelSelection: null, scripts: [], createdAt: thread.createdAt, updatedAt: thread.updatedAt,
      })
    }
    return { threads, projects: [...projects.values()] }
  }

  function update(id, row, changes) {
    const now = timestamp()
    save(id, { cwd: row.cwd, createdAt: new Date(row.createdAt * 1000).toISOString(), queue: [],
      ...overrides.get(id), ...changes, updatedAt: now })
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
    const running = { job, turn, partial: '', calls: new Map(), activeSubagentCount: 0 }
    active.set(id, running)
    try { update(id, row, { queue, last: job }) }
    catch (error) { active.delete(id); throw error }
    let result, done, code, failed = false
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
      const content = job.images?.length ? [
        ...(job.text ? [{ type: 'text', text: job.text }] : []),
        ...await Promise.all(job.images.map(async ({ mimeType, path }) => ({
          type: 'image', source: { type: 'base64', media_type: mimeType, data: await readFile(path, 'base64') },
        }))),
      ] : job.text
      const env = { ...process.env }
      if (home !== join(homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = home
      const child = launch(binary, [
        '-p', '--permission-mode', 'manual', '--permission-prompt-tool=stdio',
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--include-partial-messages', row.path ? '--resume' : '--session-id', sessionId(id),
        ...(row.data.model ? ['--model', row.data.model] : []),
        ...(row.data.effort ? ['--effort', row.data.effort] : []),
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
    void start(id).catch(error => console.error('Claude Code bridge:', error.code ?? error.name))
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
      queue: [...pending, { id: requestId, clientUserMessageId: requestId, text,
        ...(images.length ? { images } : {}),
        revision: randomUUID(), requestedAt: timestamp(), editable: true, canSteer: false }],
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
      return { connect() {}, stop() { subscription.delete(listener); if (!subscription.size) listeners.delete(id) } }
    },
    usageReport: () => claudeUsageReport(binary, home),
    goCredential: () => claudeGoCredential(home),
    providerInfo: () => ({
      instanceId: driver, driver, displayName: 'Claude Code', enabled: true, installed: true,
      version: null, status: 'ready', auth: { status: 'unknown' }, checkedAt: timestamp(), models,
    }),
    async create(cwd, requestId, selection = {}) {
      if (!(await stat(cwd)).isDirectory()) throw Error('Claude Code workspace is unavailable')
      const id = prefix + requestId
      await index()
      const previous = session(id)
      if (previous && previous.cwd !== cwd) throw Error('Claude Code request belongs to another workspace')
      if (!previous) {
        const at = timestamp()
        const { model: chosen, effort } = selection
        save(id, { cwd, createdAt: at, updatedAt: at, queue: [],
          ...(chosen && chosen !== model.slug ? { model: chosen } : {}), ...(effort ? { effort } : {}) })
      }
      return id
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
        const info = await stat(current.path)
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
          if (histories.size > 8) histories.delete(histories.keys().next().value)
        }
        history = await entry.read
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
        } else {
          const settled = { ...turn, status: job.status === 'running' ? 'interrupted' : job.status,
            completedAt: job.endedAt ? seconds(job.endedAt) : turn.completedAt }
          if (recorded) turns.splice(turns.indexOf(recorded), 1, settled)
          else turns.push(settled)
        }
      }
      const end = cursor ? turns.findIndex(turn => turn.id === cursor) : turns.length
      if (end < 0) throw Error('Invalid Claude Code history cursor')
      const start = bounded ? Math.max(0, end - 12) : 0
      const projection = projectTurns(current, turns.slice(start, end), cursor ? [] : current.data?.queue ?? [], model.slug)
      applySummary(projection.thread, current)
      if (!running && (current.data?.held || job?.status === 'running')) {
        for (const run of projection.runs) if (run.status === 'queued') run.queueHeld = true
      }
      const historyCursor = start > 0 ? turns[start].id : null
      const snapshot = { projection, snapshotSequence: nextSequence(), historyCursor, hasMoreHistory: Boolean(historyCursor),
        latestLocalTurnOrdinal: projection.turnItems.at(-1)?.ordinal ?? null }
      return cursor ? snapshot : running?.permissions?.project(snapshot) ?? snapshot
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      await lookup(id)
      const row = session(id)
      switch (command.type) {
        case 'thread.visit': return
        case 'runtime-request.respond':
          if (!row.running?.permissions) throw Error('This Claude Code request has already closed')
          row.running.permissions.respond(command)
          revision++
          notify(id, true)
          return
        case 'thread.model-selection.set': {
          const selection = command.modelSelection
          const chosen = models.find(candidate => candidate.slug === selection?.model)
          const effort = selection?.options?.find(option => option.id === 'reasoningEffort')?.value
          const options = chosen?.capabilities?.optionDescriptors[0]?.options
          if (selection?.instanceId !== driver || !chosen || (effort !== undefined && !options?.some(option => option.id === effort))) {
            throw Error('The selected Claude Code model or reasoning effort is unavailable')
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
          if (!queued) throw Error('The Claude Code queue item changed or has already started')
          if (command.type === 'queued-run.start') {
            if (row.running) throw Error('Claude Code already has an active turn')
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
            throw Error('This Claude Code connection cannot send this message')
          if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active')
            throw Error('Queue a follow-up to send it after the Claude Code turn')
          return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
      }
      throw Error('This operation is unavailable for Claude Code chats')
    },
  }
}
