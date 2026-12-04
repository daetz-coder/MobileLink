import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { mobileRequests } from './t3-requests.mjs'
import { nextSequence, projectTurns, queueRunId, threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i
const prefix = 'antigravity:'
const driver = 'antigravity'
export const isAntigravityThread = id => typeof id === 'string' && id.startsWith(prefix)
const sessionId = id => id.slice(prefix.length)
const timestamp = () => new Date().toISOString()
const seconds = value => Date.parse(value) / 1000

const runtimeModes = ['approval-required', 'auto-accept-edits', 'auto', 'full-access']
const defaultRuntimeMode = 'full-access'
const fallbackModel = {
  slug: 'default',
  name: 'Antigravity',
  isCustom: false,
  isDefault: true,
  supportedRuntimeModes: runtimeModes,
  capabilities: null,
}
const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max']
const effortPattern = /^(.+)-(low|medium|high|xhigh|max)$/
const effortLabelPattern = /\s+\((Low|Medium|High|XHigh|Max)\)$/i

function groupModels(raw, currentId) {
  const groups = new Map()
  const lookup = new Map()
  const order = []
  for (const entry of raw) {
    const modelId = typeof entry?.modelId === 'string' ? entry.modelId : ''
    if (!modelId) continue
    const rawName = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : modelId
    const match = effortPattern.exec(modelId)
    if (!match) {
      if (!groups.has(modelId)) {
        groups.set(modelId, { slug: modelId, name: rawName, efforts: new Set() })
        order.push(modelId)
      }
      lookup.set(`${modelId}:`, modelId)
      continue
    }
    const [, baseSlug, effort] = match
    const baseName = rawName.replace(effortLabelPattern, '').trim() || baseSlug
    if (!groups.has(baseSlug)) {
      groups.set(baseSlug, { slug: baseSlug, name: baseName, efforts: new Set() })
      order.push(baseSlug)
    }
    groups.get(baseSlug).efforts.add(effort)
    lookup.set(`${baseSlug}:${effort}`, modelId)
  }
  const currentMatch = typeof currentId === 'string' ? effortPattern.exec(currentId) : null
  const defaultBaseSlug = currentMatch ? currentMatch[1] : currentId
  const defaultEffortId = currentMatch ? currentMatch[2] : null
  const models = order.map((slug, idx) => {
    const group = groups.get(slug)
    const isDefault = defaultBaseSlug ? slug === defaultBaseSlug : idx === 0
    const efforts = effortOrder.filter(id => group.efforts.has(id))
    return {
      slug: group.slug,
      name: group.name,
      isCustom: false,
      isDefault,
      supportedRuntimeModes: runtimeModes,
      capabilities: efforts.length ? {
        optionDescriptors: [{
          id: 'reasoningEffort',
          label: 'Reasoning',
          role: 'reasoning',
          type: 'select',
          options: efforts.map(id => ({
            id,
            label: id === 'xhigh' ? 'xhigh' : id,
            ...(isDefault && id === defaultEffortId ? { isDefault: true } : {}),
          })),
        }],
      } : null,
    }
  })
  return { models, lookup }
}

async function discoverModels(binary, launch) {
  return await new Promise((resolve) => {
    let settled = false
    let buf = ''
    let child
    const finish = (list) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child?.kill('SIGTERM') } catch {}
      resolve(list)
    }
    const timer = setTimeout(() => finish(null), 6000)
    timer.unref?.()
    try {
      child = launch(binary, ['acp', '--stdio'], { cwd: homedir(), env: process.env, stdio: ['pipe', 'pipe', 'ignore'] })
      if (!child?.stdout || !child?.stdin) return finish(null)
      child.once('error', () => finish(null))
      child.once('close', () => finish(null))
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString()
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          const msg = parse(line)
          if (!msg) continue
          if (msg.id === 1) {
            try {
              child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'session/new',
                params: { cwd: homedir(), mcpServers: [] },
              }) + '\n')
            } catch { finish(null) }
          } else if (msg.id === 2) {
            const raw = msg.result?.models?.availableModels
            const currentId = msg.result?.models?.currentModelId
            if (!Array.isArray(raw) || raw.length === 0) return finish(null)
            const grouped = groupModels(raw, currentId)
            finish(grouped.models.length ? grouped : null)
          }
        }
      })
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      }) + '\n')
    } catch {
      finish(null)
    }
  })
}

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

function protoVarint(buffer, offset) {
  let value = 0, shift = 0
  while (offset < buffer.length) {
    const byte = buffer[offset++]
    value += (byte & 0x7f) * 2 ** shift
    if (!(byte & 0x80)) return [value, offset]
    shift += 7
    if (shift > 63) return [null, offset]
  }
  return [null, offset]
}
function protoFields(buffer) {
  const fields = []
  let offset = 0
  while (offset < buffer.length) {
    const [key, afterKey] = protoVarint(buffer, offset)
    if (key == null) break
    offset = afterKey
    const field = Math.floor(key / 8)
    const wire = key % 8
    if (wire === 0) {
      const [value, afterValue] = protoVarint(buffer, offset)
      if (value == null) break
      offset = afterValue
      fields.push({ field, wire, value })
    } else if (wire === 2) {
      const [length, afterLength] = protoVarint(buffer, offset)
      if (length == null || afterLength + length > buffer.length) break
      fields.push({ field, wire, value: buffer.subarray(afterLength, afterLength + length) })
      offset = afterLength + length
    } else if (wire === 1) offset += 8
    else if (wire === 5) offset += 4
    else break
  }
  return fields
}
function protoBytes(buffer, field) {
  if (!buffer) return null
  return protoFields(buffer).find(entry => entry.field === field && entry.wire === 2)?.value ?? null
}
function protoNumber(buffer, field) {
  if (!buffer) return null
  return protoFields(buffer).find(entry => entry.field === field && entry.wire === 0)?.value ?? null
}
function protoString(buffer) {
  if (!buffer) return ''
  const text = Buffer.from(buffer).toString('utf8')
  return text.includes('\u0000') || text.includes('\ufffd') ? '' : text
}

// Every stored conversation keeps one timestamped step per message, tool call included. Replaying
// a session over ACP returns the text only, so history bubbles read their real time from here.
function readStepTimeline(dbPath) {
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare('SELECT step_type, metadata, step_payload FROM steps ORDER BY idx').all()
    const timeline = []
    for (const row of rows) {
      // Steps carry their own start time (field 6) once the model or tool begins; user messages
      // and pending steps only have the creation time (field 1).
      const at = protoNumber(protoBytes(row.metadata, 6), 1) ?? protoNumber(protoBytes(row.metadata, 1), 1)
      if (!(at > 0)) continue
      const payload = row.step_payload
      if (row.step_type === 14) {
        const text = protoString(protoBytes(protoBytes(payload, 19), 2)) || protoString(protoBytes(payload, 2))
        if (text.trim()) timeline.push({ kind: 'user', at, text })
      } else if (row.step_type === 15) {
        const text = protoString(protoBytes(protoBytes(payload, 20), 1)) || protoString(protoBytes(payload, 1))
        if (text.trim()) timeline.push({ kind: 'agent', at, text })
      } else if (row.step_type === 132) {
        const callId = protoString(protoBytes(protoBytes(protoBytes(payload, 5), 4), 1)) ||
          protoString(protoBytes(payload, 1))
        if (callId) timeline.push({ kind: 'tool', at, callId })
      }
    }
    return timeline
  } catch {
    return null
  } finally {
    try { db?.close() } catch {}
  }
}

function applyAcpToolUpdate(turn, update, calls, at, itemId) {
  const callId = update.toolCallId ?? 'tool-' + randomUUID()
  let item = calls.get(callId)
  const args = update.args ?? update.rawInput ?? {}
  const name = update.name ?? update.title ?? 'tool'
  const command = args?.CommandLine ?? args?.command
  if (!item) {
    item = {
      type: typeof command === 'string' && command ? 'commandExecution' : 'claudeTool',
      id: itemId(callId),
      tool: name,
      arguments: args,
      command,
      output: '',
      aggregatedOutput: '',
      status: update.status === 'failed' ? 'failed' : update.status === 'completed' ? 'completed' : 'inProgress',
      at,
    }
    calls.set(callId, item)
    turn.items.push(item)
  } else if (update.status === 'failed') item.status = 'failed'
  else if (update.status === 'completed') item.status = 'completed'
  if (typeof update.rawOutput === 'string') {
    item.output = item.aggregatedOutput = update.rawOutput.slice(0, 16000)
  } else if (update.rawOutput && typeof update.rawOutput === 'object') {
    const text = typeof update.rawOutput.output === 'string' ? update.rawOutput.output : JSON.stringify(update.rawOutput)
    item.output = item.aggregatedOutput = text.slice(0, 16000)
  } else if (Array.isArray(update.content)) {
    const text = update.content
      .map(part => part?.content?.text ?? part?.text ?? '')
      .filter(Boolean)
      .join('\n')
    if (text) item.output = item.aggregatedOutput = text.slice(0, 16000)
  }
  return item
}

// ACP raises one permission request per guarded tool call. Supervised turns forward every request
// to the phone; the wider modes answer routine ones here so only commands still ask.
function acpPermissions(threadId, turnId, write, mode) {
  const projection = mobileRequests()
  const pending = new Map()
  const answer = (rpcId, allowed) => write({
    jsonrpc: '2.0',
    id: rpcId,
    result: { outcome: { outcome: 'selected', optionId: allowed ? 'allow' : 'deny' } },
  })
  return {
    summary: () => projection.summaries()[0]?.request ?? null,
    project: snapshot => projection.project(snapshot),
    request(rpcId, params) {
      const call = params?.toolCall ?? {}
      const kind = call.kind ?? 'other'
      const automatic = mode === 'auto'
        ? kind !== 'execute'
        : mode === 'auto-accept-edits'
          ? kind === 'read' || kind === 'edit'
          : false
      if (automatic) return answer(rpcId, true)
      const requestId = String(rpcId)
      pending.set(requestId, { rpcId })
      const args = call.args ?? call.rawInput ?? {}
      const command = typeof args.CommandLine === 'string'
        ? [call.title || call.name || 'tool', args.CommandLine].filter(Boolean).join('\n')
        : [call.title || call.name || 'tool', JSON.stringify(args, null, 2)].filter(Boolean).join('\n')
      projection.observe({
        id: requestId,
        method: 'item/commandExecution/requestApproval',
        params: { threadId, turnId, command: command.slice(0, 8000) },
      })
    },
    respond(command) {
      const entry = pending.get(command.requestId)
      if (!entry) throw Error('This Antigravity request has already closed.')
      if (command.decision !== 'accept' && command.decision !== 'decline')
        throw Error('Choose allow once or decline.')
      answer(entry.rpcId, command.decision === 'accept')
      pending.delete(command.requestId)
      projection.observe({ method: 'serverRequest/resolved', params: { requestId: command.requestId } })
    },
    resolveAll(decision) {
      for (const [requestId, entry] of pending) {
        answer(entry.rpcId, decision === 'accept')
        projection.observe({ method: 'serverRequest/resolved', params: { requestId } })
      }
      pending.clear()
    },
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

// The IDE and the CLI keep separate app-data directories, and each one's summary table lists the
// other's conversations with its own directory name. Trust the directory that holds the files.
function resolveAppDataDir(base, conversationId, preferred) {
  for (const candidate of [...new Set([preferred, 'antigravity-cli', 'antigravity'].filter(Boolean))]) {
    const conversations = join(base, candidate, 'conversations')
    if (existsSync(join(conversations, conversationId + '.db')) ||
        existsSync(join(conversations, conversationId + '.pb'))) return candidate
  }
  return preferred
}

function readDbRows(dbPath, base = dirname(dbPath)) {
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare(`
      SELECT conversation_id, title, preview, workspace_uris, status,
             last_modified_time, last_user_input_time, app_data_dir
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
        appDataDir: resolveAppDataDir(base, cid,
          (typeof row.app_data_dir === 'string' && row.app_data_dir.trim()) || 'antigravity'),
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

function buildTurnsFromAcpUpdates(threadId, updates, fallbackTs, timeline = null) {
  const turns = []
  let currentTurn = null
  let lastKind = null
  let currentAgentItem = null
  const calls = new Map()
  const steps = { user: [], agent: [], tool: [] }
  const taken = { user: 0, agent: 0, tool: 0 }
  for (const step of timeline ?? []) steps[step.kind]?.push(step)
  let seq = 0

  // Pair each replayed update with the stored step that produced it so history keeps real times.
  const atOf = (kind, text, callId) => {
    const list = steps[kind]
    let index = taken[kind]
    if (callId || text) {
      const match = list.findIndex((step, position) => position >= index &&
        (callId ? step.callId === callId : step.text === text))
      if (match !== -1) index = match
    }
    const step = list[index]
    if (!step) return new Date(fallbackTs * 1000).toISOString()
    taken[kind] = index + 1
    return new Date(step.at * 1000).toISOString()
  }

  const ensureTurn = () => {
    if (!currentTurn) {
      const idx = ++seq
      currentTurn = {
        id: `${threadId}:acp:${idx}`,
        startedAt: fallbackTs,
        completedAt: fallbackTs,
        status: 'completed',
        items: [],
      }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (const update of updates) {
    const kind = update?.sessionUpdate
    if (kind === 'user_message_chunk') {
      const text = update.content?.type === 'text' && typeof update.content.text === 'string'
        ? update.content.text : ''
      if (!text) continue
      if (lastKind === 'user_message_chunk' && currentTurn?.items[0]?.type === 'userMessage') {
        currentTurn.items[0].content[0].text += text
      } else {
        const idx = ++seq
        const at = atOf('user', text)
        currentTurn = {
          id: `${threadId}:acp:${idx}`,
          startedAt: seconds(at),
          completedAt: seconds(at),
          status: 'completed',
          items: [{
            type: 'userMessage',
            id: `${threadId}:acp-user:${idx}`,
            content: [{ type: 'text', text }],
            at,
          }],
        }
        turns.push(currentTurn)
        currentAgentItem = null
      }
      lastKind = 'user_message_chunk'
    } else if (kind === 'agent_message_chunk') {
      const text = update.content?.type === 'text' && typeof update.content.text === 'string'
        ? update.content.text : ''
      if (!text) continue
      const turn = ensureTurn()
      if (lastKind === 'agent_message_chunk' && currentAgentItem) {
        currentAgentItem.text += text
      } else {
        const idx = ++seq
        currentAgentItem = {
          type: 'agentMessage',
          id: `${threadId}:acp-agent:${idx}`,
          text,
          streaming: false,
          at: atOf('agent'),
        }
        turn.items.push(currentAgentItem)
      }
      lastKind = 'agent_message_chunk'
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const turn = ensureTurn()
      applyAcpToolUpdate(turn, update, calls, atOf('tool', null, update.toolCallId),
        id => `${threadId}:acp-tool:${id}`)
      currentAgentItem = null
      lastKind = kind
    }
  }
  for (const turn of turns) {
    if (turn.items[0]?.type === 'userMessage' && turn.items[0].at) turn.startedAt = seconds(turn.items[0].at)
    const stamps = turn.items.map(item => (item.at ? seconds(item.at) : null)).filter(Number.isFinite)
    turn.completedAt = stamps.length ? Math.max(...stamps) : turn.startedAt
  }
  return turns
}

async function loadAcpHistory(binary, launch, threadId, conversationId, cwd, appDataDir, fallbackTs, timeline = null) {
  return await new Promise((resolve) => {
    let settled = false
    let buf = ''
    let child
    const updates = []
    const finish = (turns) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { child?.kill('SIGTERM') } catch {}
      resolve(turns)
    }
    const timer = setTimeout(() => finish(updates.length ? buildTurnsFromAcpUpdates(threadId, updates, fallbackTs, timeline) : null), 10_000)
    timer.unref?.()
    try {
      const args = ['acp', '--stdio', '--app-data-dir', appDataDir || 'antigravity']
      child = launch(binary, args, { cwd: cwd || homedir(), env: process.env, stdio: ['pipe', 'pipe', 'ignore'] })
      if (!child?.stdout || !child?.stdin) return finish(null)
      child.once('error', () => finish(null))
      child.once('close', () => finish(updates.length ? buildTurnsFromAcpUpdates(threadId, updates, fallbackTs, timeline) : null))
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString()
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          const msg = parse(line)
          if (!msg) continue
          if (msg.id === 1) {
            try {
              child.stdin.write(JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'session/load',
                params: { sessionId: conversationId, cwd: cwd || homedir(), mcpServers: [] },
              }) + '\n')
            } catch { finish(null) }
          } else if (msg.method === 'session/update' && msg.params?.update) {
            updates.push(msg.params.update)
          } else if (msg.id === 2) {
            finish(updates.length ? buildTurnsFromAcpUpdates(threadId, updates, fallbackTs, timeline) : [])
          }
        }
      })
      child.stdin.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: {} },
      }) + '\n')
    } catch {
      finish(null)
    }
  })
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
  const usageLogPath = join(directory, 'usage.jsonl')
  const discovered = launch === spawn ? await discoverModels(binary, launch).catch(() => null) : null
  const models = discovered?.models ?? [fallbackModel]
  const modelLookup = discovered?.lookup ?? new Map()
  const defaultModel = models.find(entry => entry.isDefault) ?? models[0]
  function resolveCliModel(baseSlug, effort) {
    if (!baseSlug) return null
    if (effort && modelLookup.has(`${baseSlug}:${effort}`)) return modelLookup.get(`${baseSlug}:${effort}`)
    if (modelLookup.has(`${baseSlug}:`)) return modelLookup.get(`${baseSlug}:`)
    const entry = models.find(item => item.slug === baseSlug)
    const options = entry?.capabilities?.optionDescriptors?.[0]?.options ?? []
    const defaultOpt = options.find(opt => opt.isDefault) ?? options.find(opt => opt.id === 'medium') ?? options[0]
    if (defaultOpt && modelLookup.has(`${baseSlug}:${defaultOpt.id}`)) {
      return modelLookup.get(`${baseSlug}:${defaultOpt.id}`)
    }
    return baseSlug
  }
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
  const acpHistories = new Map()
  let dbSessions = new Map(), dbVersion = '', indexedAt = -Infinity, indexing, revision = 0

  async function index(force = false) {
    if (!force && Date.now() - indexedAt < 3000) return dbSessions
    indexing ??= (async () => {
      const base = dirname(home)
      const dbPaths = [join(home, 'conversation_summaries.db'), join(base, 'antigravity-cli', 'conversation_summaries.db')]
      const present = (await Promise.all(dbPaths.map(async (path) => {
        const [info, wal] = await Promise.all([stat(path).catch(() => null), stat(path + '-wal').catch(() => null)])
        return info?.isFile() ? { path, info, wal } : null
      }))).filter(Boolean)
      if (!present.length) {
        dbSessions = new Map()
        indexedAt = Date.now()
        return dbSessions
      }
      const nextVersion = present
        .map(entry => `${entry.info.mtimeMs}:${entry.info.size}:${entry.wal?.mtimeMs ?? 0}:${entry.wal?.size ?? 0}`)
        .join('|')
      if (nextVersion !== dbVersion) {
        const merged = new Map()
        for (const entry of present) {
          for (const [id, row] of readDbRows(entry.path, base)) {
            const existing = merged.get(id)
            if (!existing || row.updatedAt > existing.updatedAt) merged.set(id, row)
          }
        }
        dbSessions = merged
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
      appDataDir: dbRow?.appDataDir ?? 'antigravity-cli',
      cwd: dbRow?.cwd ?? data.cwd,
      name: data?.title ?? dbRow?.title ?? data?.last?.text?.trim().replace(/\s+/g, ' ').slice(0, 120) ?? 'Antigravity',
      preview: dbRow?.preview ?? '',
      providerInstanceId: driver,
      model: data?.model ?? defaultModel.slug,
      reasoningEffort: data?.effort,
      runtimeMode: data?.runtimeMode ?? defaultRuntimeMode,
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
    thread.runtimeMode = row.runtimeMode ?? defaultRuntimeMode
    thread.latestUserMessageAt = row.running?.job.at ?? row.latestUserMessageAt
    thread.queuedMessageCount = queue.length
    if (!job) return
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

    let result, done, code, failed = false, turnUsage = null, stderrTail = ''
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
      const resolvedModel = (row.data?.model || row.data?.effort)
        ? resolveCliModel(row.data?.model ?? defaultModel.slug, row.data?.effort)
        : null
      const runtimeMode = row.data?.runtimeMode ?? defaultRuntimeMode
      if (runtimeMode === 'full-access') {
        const args = [
          '--output-format', 'stream-json',
          '--dangerously-skip-permissions',
          ...(remoteConversationId ? ['--conversation', remoteConversationId] : []),
          ...(resolvedModel ? ['--model', resolvedModel] : []),
          ...(!resolvedModel && row.data?.effort ? ['--effort', row.data.effort] : []),
          '-p', promptText,
        ]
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
            if (step.usage && typeof step.usage === 'object') turnUsage = step.usage
            if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
              running.partial += step.text_delta
              notify(id, false)
            }
            continue
          }
          if (event.event === 'result' && event.result) {
            if (event.result.usage && typeof event.result.usage === 'object') turnUsage = event.result.usage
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
      } else {
        // ACP keeps the session live for the turn so tool permission requests can reach the phone;
        // print mode cannot prompt and silently auto-denies guarded tools.
        const appDataDir = row.appDataDir || 'antigravity-cli'
        const child = launch(binary, ['acp', '--stdio', '--app-data-dir', appDataDir],
          { cwd: row.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
        child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-1000) })
        running.child = child
        const write = message => {
          try { child.stdin.write(JSON.stringify(message) + '\n') } catch { failed = true }
        }
        running.permissions = acpPermissions(id, turn.id, write, runtimeMode)
        running.terminate = () => {
          running.permissions.resolveAll('decline')
          write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: remoteConversationId } })
          terminateChild(child)
        }
        done = new Promise(resolve => {
          let settled = false
          const finish = (exitCode) => { if (!settled) { settled = true; resolve(exitCode) } }
          child.once('error', () => { failed = true; finish(1) })
          child.once('close', finish)
        })
        const flush = () => {
          if (!running.partial.trim()) { running.partial = ''; return }
          turn.items.push({
            type: 'agentMessage',
            id: 'antigravity-item:' + randomUUID(),
            text: running.partial.trimEnd(),
            streaming: false,
            at: timestamp(),
          })
          running.partial = ''
        }
        const startTimer = setTimeout(() => terminateChild(child), 30_000)
        startTimer.unref?.()
        write({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })
        for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
          const message = parse(line)
          if (!message) continue
          if (message.method === 'session/update' && message.params?.update) {
            const update = message.params.update
            if (update.sessionUpdate === 'agent_message_chunk') {
              const text = update.content?.type === 'text' && typeof update.content.text === 'string'
                ? update.content.text : ''
              if (text) {
                running.partial += text
                notify(id, false)
              }
            } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
              flush()
              applyAcpToolUpdate(turn, update, running.calls, timestamp(),
                () => 'antigravity-item:' + randomUUID())
              notify(id, false)
            }
            continue
          }
          if (message.method === 'session/request_permission') {
            running.permissions.request(message.id, message.params)
            revision++
            notify(id, true)
            continue
          }
          if (message.id === 1) {
            clearTimeout(startTimer)
            if (message.error) {
              failed = true
              terminateChild(child)
            } else if (remoteConversationId) {
              write({ jsonrpc: '2.0', id: 2, method: 'session/resume',
                params: { sessionId: remoteConversationId, cwd: row.cwd, mcpServers: [] } })
            } else {
              write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: row.cwd, mcpServers: [] } })
            }
            continue
          }
          if (message.id === 2) {
            if (message.error && remoteConversationId) {
              remoteConversationId = null
              write({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: row.cwd, mcpServers: [] } })
              continue
            }
            const session = message.result?.sessionId
            if (message.error || typeof session !== 'string' || !session) {
              failed = true
              terminateChild(child)
              continue
            }
            remoteConversationId = session
            const modelId = resolvedModel ?? message.result?.models?.currentModelId
            if (modelId) {
              write({ jsonrpc: '2.0', id: 3, method: 'session/set_model',
                params: { sessionId: session, modelId } })
            }
            write({ jsonrpc: '2.0', id: 4, method: 'session/prompt',
              params: { sessionId: session, prompt: [{ type: 'text', text: promptText }] } })
            continue
          }
          if (message.id === 4) {
            const usage = message.result?.usage
            if (usage && typeof usage === 'object') {
              turnUsage = {
                input_tokens: usage.inputTokens,
                output_tokens: usage.outputTokens,
                cache_read_tokens: usage.cachedReadTokens,
                thinking_tokens: usage.thoughtTokens,
                total_tokens: usage.totalTokens,
              }
            }
            const stop = message.result?.stopReason
            result = message.error
              ? { is_error: true, result: message.error.message }
              : stop === 'end_turn' || stop === 'max_tokens' || stop === 'cancelled'
                ? { is_error: false }
                : { is_error: true, result: `Antigravity stopped: ${stop ?? 'unknown'}` }
            flush()
            notify(id, false)
            terminateChild(child)
          }
        }
        clearTimeout(startTimer)
      }
    } catch {
      failed = true
      running.terminate?.()
    } finally {
      code = await done
      running.permissions?.resolveAll('decline')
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
    if (turnUsage && typeof turnUsage === 'object') {
      try {
        appendFileSync(usageLogPath, JSON.stringify({
          timestamp: timestamp(),
          session: remoteConversationId ?? sessionId(id),
          model: row.data?.model ?? defaultModel.slug,
          usage: turnUsage,
        }) + '\n', { mode: 0o600 })
      } catch {}
    }
    const settledTurn = { ...turn, status, completedAt: seconds(timestamp()) }
    const existingTurns = Array.isArray(overrides.get(id)?.turns) ? overrides.get(id).turns : []
    const nextTurns = [...existingTurns.filter(entry => entry.id !== settledTurn.id), settledTurn]
    try {
      if (remoteConversationId) acpHistories.delete(remoteConversationId)
      await index(true)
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
          ...(chosen && chosen !== defaultModel.slug ? { model: chosen } : {}),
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
      let turns = [...(Array.isArray(current.data?.turns) ? current.data.turns : [])]
      if (current.conversationId && launch === spawn) {
        const convDir = join(dirname(home), current.appDataDir || 'antigravity', 'conversations')
        const [dbInfo, walInfo, pbInfo] = await Promise.all([
          stat(join(convDir, `${current.conversationId}.db`)).catch(() => null),
          stat(join(convDir, `${current.conversationId}.db-wal`)).catch(() => null),
          stat(join(convDir, `${current.conversationId}.pb`)).catch(() => null),
        ])
        const version = dbInfo?.isFile()
          ? `db:${dbInfo.ino}:${dbInfo.mtimeMs}:${dbInfo.size}:${walInfo?.mtimeMs ?? 0}:${walInfo?.size ?? 0}`
          : pbInfo?.isFile()
            ? `pb:${pbInfo.ino}:${pbInfo.mtimeMs}:${pbInfo.size}`
            : `ts:${current.updatedAt}`
        let cached = acpHistories.get(current.conversationId)
        if (cached?.version !== version) {
          const timeline = dbInfo?.isFile()
            ? readStepTimeline(join(convDir, `${current.conversationId}.db`))
            : null
          const next = {
            version,
            read: loadAcpHistory(
              binary,
              launch,
              id,
              current.conversationId,
              current.cwd,
              current.appDataDir,
              current.updatedAt,
              timeline,
            ).catch(() => null),
          }
          acpHistories.delete(current.conversationId)
          acpHistories.set(current.conversationId, next)
          if (acpHistories.size > 16) acpHistories.delete(acpHistories.keys().next().value)
          cached = next
        }
        const loaded = await cached.read
        if (Array.isArray(loaded) && loaded.length > 0) {
          turns = loaded
        }
      }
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
      const projection = projectTurns(current, turns.slice(start, end), cursor ? [] : current.data?.queue ?? [], defaultModel.slug)
      applySummary(projection.thread, current)
      if (!running && (current.data?.held || job?.status === 'running')) {
        for (const run of projection.runs) if (run.status === 'queued') run.queueHeld = true
      }
      const historyCursor = start > 0 ? turns[start].id : null
      const snapshot = {
        projection,
        snapshotSequence: nextSequence(),
        historyCursor,
        hasMoreHistory: Boolean(historyCursor),
        latestLocalTurnOrdinal: projection.turnItems.at(-1)?.ordinal ?? null,
      }
      return cursor ? snapshot : (running?.permissions?.project(snapshot) ?? snapshot)
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      await lookup(id)
      const row = session(id)
      switch (command.type) {
        case 'thread.visit': return
        case 'runtime-request.respond':
          if (!row.running?.permissions) throw Error('This Antigravity request has already closed')
          row.running.permissions.respond(command)
          revision++
          notify(id, true)
          return
        case 'thread.runtime-mode.set': {
          if (!runtimeModes.includes(command.runtimeMode))
            throw Error('That Antigravity runtime mode is unavailable')
          // A running turn keeps the mode it started with; the change lands on the next turn.
          return update(id, row, { runtimeMode: command.runtimeMode })
        }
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
