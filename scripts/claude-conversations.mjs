import { claudeGoCredential, claudeUsageReport } from './usage-accounts.mjs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, constants } from 'node:fs'
import { access, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'
import { claudePermissionRequests } from './claude-permissions.mjs'
import {
  applyRunSummary, chatSeconds as seconds, chatTimestamp as timestamp, chatUuid as uuid,
  conversationTurn as turnFor, createBridgeSubscriptions, createBridgeThread, createSessionStore, dispatchBridgeCommand,
  messageBlocks as blocks, paginateDetail, parseLine as parse, queuePrompt,
  selectBridgeModel, terminateChild, textOfBlocks as textOf,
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
  if (row?.type !== 'user' || row.isMeta || row.isSidechain || row.isCompactSummary || row.isVisibleInTranscriptOnly)
    return ''
  const text = textOf(blocks(row.message))
  return /^<(?:local-command-caveat|command-name|local-command-stdout|local-command-stderr|system-reminder|task-notification)>/.test(text.trim())
    ? '' : text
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
  let first, recent, title, result, detectedModel, detectedEffort
  for await (const line of lines) {
    const row = parse(line)
    if (row?.sessionId !== id || row.isSidechain) continue
    if (row.type === 'custom-title' && row.customTitle) title = row.customTitle
    if (!Number.isFinite(Date.parse(row.timestamp))) continue
    if (row.type === 'assistant') {
      const model = transcriptModel(row.requestedModel, row.message?.model)
      if (model) detectedModel = model
      const effort = transcriptEffort(row)
      if (effort) detectedEffort = effort
    }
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
    branch: first.gitBranch, result, detectedModel, detectedEffort,
  }
}

export async function loadClaudeConversations(state, {
  home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  configuredBinary = process.env.MOBILECODEX_CLAUDE_BIN,
  launch = spawn,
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
  const metadata = new Map()
  const histories = new Map()
  let sessions = new Map(), indexedAt = -Infinity, indexing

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
    store.save(id, { cwd: row.cwd, createdAt: new Date(row.createdAt * 1000).toISOString(), queue: [],
      ...overrides.get(id), ...changes, updatedAt: now })
    notify(id, true)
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
    void start(id).catch(error => console.error('Claude Code bridge:', error.code ?? error.name))
  }
  async function prompt(id, requestId, text, images = []) {
    return queuePrompt({ lookup, session, update, kick }, id, requestId, text, images)
  }

  return {
    catalog,
    revision: () => revision,
    onCatalogChange,
    async workspaceForThread(id) { return (await lookup(id)).cwd },
    follow,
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
        } else {
          const settled = { ...turn, status: job.status === 'running' ? 'interrupted' : job.status,
            completedAt: job.endedAt ? seconds(job.endedAt) : turn.completedAt }
          if (recorded) turns.splice(turns.indexOf(recorded), 1, settled)
          else turns.push(settled)
        }
      }
      return paginateDetail({ id, row: current, turns, running, job, modelSlug: model.slug,
        bounded, cursor, label: 'Claude Code', applySummary })
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      await lookup(id)
      const row = session(id)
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
