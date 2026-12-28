import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, watch as watchFs, writeFileSync } from 'node:fs'
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { mobileRequests } from './t3-requests.mjs'
import { threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'
import {
  applyRunSummary, bridgeProject, chatSeconds as seconds, chatTimestamp as timestamp, chatUuid as uuid,
  conversationTurn as turnFor, createBridgeSubscriptions, createBridgeThread, createSessionStore, dispatchBridgeCommand,
  messageBlocks as blocks, paginateDetail, parseLine as parse, queuePrompt,
  saveBridgeRow, selectBridgeModel, terminateChild, textOfBlocks as textOf,
} from './chat-bridge-core.mjs'
import {
  buildTurnsFromHubSteps, collectActiveBackgroundTasks, createAntigravityHub, extractResolvedBackgroundTask, extractStepError,
  extractStepUserText, isBackgroundTaskStep, isGeneratingStepStatus, isTerminalCascadeStatus,
} from './antigravity-hub.mjs'

const prefix = 'antigravity:'
const driver = 'antigravity'
export const isAntigravityThread = id => typeof id === 'string' && id.startsWith(prefix)
const sessionId = id => id.slice(prefix.length)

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
const execFileAsync = promisify(execFile)
const effortOrder = ['low', 'medium', 'high', 'xhigh', 'max']
const effortPattern = /^(.+)-(low|medium|high|xhigh|max)$/
const effortLabelPattern = /\s+\((Low|Medium|High|XHigh|Max)\)$/i

function promptWithImages(job) {
  const paths = (job.images ?? []).map(({ path }) => path).filter(Boolean)
  return [job.text, ...paths.map(path => `Attached image: ${path}`)].filter(Boolean).join('\n\n')
}

function isWorkerModel(model) {
  return typeof model === 'string' && /(?:^|-)worker(?:-|$)/.test(model)
}

function parseModelId(modelId) {
  if (typeof modelId !== 'string' || !modelId.trim()) return null
  const trimmed = modelId.trim()
  const match = effortPattern.exec(trimmed)
  return match ? { model: match[1], effort: match[2] } : { model: trimmed, effort: undefined }
}

function groupModels(raw, currentId) {
  const groups = new Map()
  const lookup = new Map()
  const order = []
  for (const entry of raw) {
    const modelId = typeof entry?.modelId === 'string' ? entry.modelId : ''
    if (!modelId || isWorkerModel(modelId)) continue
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
    const timer = setTimeout(() => finish(null), 20_000)
    timer.unref?.()
    try {
      child = launch(binary, ['acp', '--stdio'], { cwd: homedir(), env: process.env, stdio: ['pipe', 'pipe', 'ignore'] })
      if (!child?.stdout || !child?.stdin) return finish(null)
      child.stdin.on('error', () => finish(null))
      child.once('error', () => finish(null))
      child.once('close', () => finish(null))
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString()
        let start = 0
        let nl
        while ((nl = buf.indexOf('\n', start)) !== -1) {
          const line = buf.slice(start, nl)
          start = nl + 1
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
        if (start > 0) buf = buf.slice(start)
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

// The IDE records the model used for each generation here, and an unanswered ask_question
// stays as the last step. Both are needed before the chat's history is replayed over ACP.
function readConversationMeta(dbPath) {
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    let model = null
    try {
      const rows = db.prepare('SELECT data FROM gen_metadata ORDER BY idx DESC LIMIT 16').iterate()
      for (const row of rows) {
        // Newer IDEs wrap generation details in field 1.
        const selected = parseModelId(protoString(protoBytes(protoBytes(row.data, 3), 28)))
        if (selected) {
          model = selected
          break
        }
        const details = protoBytes(row.data, 19) ? row.data : protoBytes(row.data, 1)
        const slug = protoString(protoBytes(details, 19))
        if (!slug) continue
        const display = protoString(protoBytes(details, 21))
        const effort = /\((Low|Medium|High|XHigh|Max)\)/i.exec(display)?.[1]?.toLowerCase()
        model = { model: slug, ...(effort ? { effort } : {}) }
        break
      }
    } catch {}
    let ask = null
    try {
      const user = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx DESC LIMIT 1').get()
      const input = protoBytes(user?.step_payload, 19)
      const config = protoBytes(protoBytes(input, 12), 1)
      // Desktop stores the orchestrator in the prompt configuration. Generation
      // metadata only reports the Gemini worker on current builds.
      if (protoNumber(protoBytes(config, 60), 1) === 1556) {
        model = { model: 'gemini-pro-orchestrator-neon' }
      }
      const last = db.prepare('SELECT idx, step_type, step_payload FROM steps ORDER BY idx DESC LIMIT 1').get()
      if (last?.step_type === 132) {
        const call = protoBytes(protoBytes(last.step_payload, 5), 4)
        if (protoString(protoBytes(call, 2)) === 'ask_question') {
          const parsed = JSON.parse(protoString(protoBytes(call, 3)) || 'null')
          const questions = Array.isArray(parsed?.questions) ? parsed.questions : []
          if (questions.length) {
            ask = { callId: protoString(protoBytes(call, 1)) || `ask-${last.idx}`, questions }
          }
        }
      }
    } catch {}
    const backgroundTasks = []
    try {
      const first = db.prepare(
        'SELECT idx FROM steps WHERE status = 6 AND length(task_details) > 0 ORDER BY idx LIMIT 1',
      ).get()
      if (first) {
        // Replay in order, since IDs may be reused and a terminal step can
        // replace a running task even without a separate wake-up message.
        const activeTasks = new Map()
        const rows = db.prepare(`
          SELECT status, step_type, task_details, metadata,
                 CASE WHEN step_type = 101 THEN step_payload END AS message
          FROM steps WHERE idx >= ? AND (step_type = 101 OR length(task_details) > 0)
          ORDER BY idx
        `).iterate(first.idx)
        for (const row of rows) {
          if (row.step_type === 101) {
            const payload = protoBytes(row.message, 114)
            const message = protoString(protoBytes(payload, 1)) || protoString(payload)
            const resolved = extractResolvedBackgroundTask({ type: 'SYSTEM_MESSAGE', message })
            if (resolved) activeTasks.delete(resolved.taskId)
            continue
          }
          const taskId = protoString(protoBytes(row.task_details, 1)).trim()
          if (!taskId) continue
          if (row.status !== 6) {
            activeTasks.delete(taskId)
            continue
          }
          const summary = protoString(protoBytes(row.task_details, 7)).trim()
          const command = protoString(protoBytes(row.task_details, 4)).trim()
          const description = (summary || command).replace(/\s+/g, ' ').slice(0, 200)
          const atSec = protoNumber(protoBytes(row.metadata, 6), 1) ?? protoNumber(protoBytes(row.metadata, 1), 1)
          activeTasks.set(taskId, {
            taskId, kind: 'background_task',
            ...(description ? { description } : {}),
            createdAtMs: atSec > 0 ? atSec * 1000 : null,
          })
        }
        for (const task of activeTasks.values()) backgroundTasks.push(task)
      }
    } catch {}
    const workerModel = isWorkerModel(model?.model)
    return { model: workerModel ? null : model, workerModel, ask, backgroundTasks }
  } catch {
    return null
  } finally {
    try { db?.close() } catch {}
  }
}

function pendingAskText(questions) {
  return questions.map((question) => {
    const options = (Array.isArray(question?.options) ? question.options : [])
      .map((option) => typeof option === 'string' ? option : option?.text ?? option?.label ?? '')
      .filter(Boolean)
    return [question?.question, ...options.map((option) => `- ${option}`)].filter(Boolean).join('\n')
  }).filter(Boolean).join('\n\n')
}

function applyAcpToolUpdate(turn, update, calls, at, itemId) {
  const callId = update.toolCallId ?? 'tool-' + randomUUID()
  let item = calls.get(callId)
  const args = update.args ?? update.rawInput ?? {}
  const name = update.name ?? update.title ?? 'tool'
  const command = args?.CommandLine ?? args?.command
  const subagent = name === 'invoke_subagent'
  const isCommand = !subagent && typeof command === 'string' && command
  if (!item) {
    item = {
      type: subagent ? 'providerSubagent' : isCommand ? 'commandExecution' : 'claudeTool',
      id: itemId(callId),
      tool: name,
      arguments: args,
      command,
      output: '',
      aggregatedOutput: '',
      status: update.status === 'failed' ? 'failed' : update.status === 'completed' ? 'completed' : 'inProgress',
      at,
      ...(subagent ? {
        title: (typeof args.Role === 'string' && args.Role.trim()) ||
          (typeof args.TypeName === 'string' && args.TypeName.trim()) ||
          'Subagent',
        prompt: typeof args.Prompt === 'string' ? args.Prompt : '',
        model: typeof args.Model === 'string' && args.Model && args.Model !== 'inherit' ? args.Model : null,
        startedAtMs: Date.parse(at) || Date.now(),
      } : {}),
    }
    calls.set(callId, item)
    turn.items.push(item)
  } else {
    if (item.type === 'providerSubagent') {
      if (!item.title && (typeof args.Role === 'string' || typeof args.TypeName === 'string')) {
        item.title = (typeof args.Role === 'string' && args.Role.trim()) ||
          (typeof args.TypeName === 'string' && args.TypeName.trim()) ||
          'Subagent'
      }
      if (!item.prompt && typeof args.Prompt === 'string') item.prompt = args.Prompt
      if (!item.model && typeof args.Model === 'string' && args.Model && args.Model !== 'inherit') item.model = args.Model
    }
    if (update.status === 'failed') {
      item.status = 'failed'
      if (item.type === 'providerSubagent') {
        item.at = at
        item.completedAtMs = Date.parse(at) || Date.now()
      }
    } else if (update.status === 'completed') {
      item.status = 'completed'
      if (item.type === 'providerSubagent') {
        item.at = at
        item.completedAtMs = Date.parse(at) || Date.now()
      }
    }
  }
  if (item.type === 'providerSubagent' && update.rawOutput && typeof update.rawOutput === 'object') {
    item.childConversationId = update.rawOutput.childConversationId ?? update.rawOutput.conversationId ?? item.childConversationId
  }
  if (typeof update.rawOutput === 'string') {
    setCompactOutput(item, update.rawOutput, item.status === 'failed')
  } else if (update.rawOutput && typeof update.rawOutput === 'object') {
    const text = typeof update.rawOutput.output === 'string' ? update.rawOutput.output : JSON.stringify(update.rawOutput)
    setCompactOutput(item, text, item.status === 'failed')
  } else if (Array.isArray(update.content)) {
    const text = update.content
      .map(part => part?.content?.text ?? part?.text ?? '')
      .filter(Boolean)
      .join('\n')
    if (text) setCompactOutput(item, text, item.status === 'failed')
  }
  return item
}

// ACP raises one permission request per guarded tool call. Supervised turns forward every request

const readOnlyAntigravityTools = new Set([
  'view_file', 'view_file_outline', 'view_code_item', 'find_by_name', 'grep_search', 'list_dir',
])

function compactAntigravityOutput(toolName, text, isError = false) {
  if (!text) return ''
  if (isError) return text.length > 2000 ? '…' + text.slice(-2000) : text
  const limit = readOnlyAntigravityTools.has(toolName) ? 400
    : toolName === 'invoke_subagent' ? 8000 : 1600
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function setCompactOutput(item, text, isError = false) {
  const compacted = compactAntigravityOutput(item.tool, text, isError)
  if (item.type === 'commandExecution') item.aggregatedOutput = compacted
  else item.output = compacted
}
// to the phone; the wider modes answer routine ones here so only commands still ask.
function acpPermissions(threadId, turnId, write, mode) {
  const projection = mobileRequests()
  const pending = new Map()
  const answer = ({ rpcId, options }, allowed) => {
    const optionId = options?.length
      ? options.find(option => option.kind === (allowed ? 'allow_once' : 'reject_once'))?.optionId
      : allowed ? 'allow' : 'deny'
    const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    write({ jsonrpc: '2.0', id: rpcId, result: { outcome } })
  }
  return {
    summary: () => projection.summaries()[0]?.request ?? null,
    project: snapshot => projection.project(snapshot),
    request(rpcId, params) {
      const call = params?.toolCall ?? {}
      const kind = call.kind ?? 'other'
      const automatic = mode === 'full-access'
        ? true
        : mode === 'auto'
          ? kind !== 'execute'
          : mode === 'auto-accept-edits'
            ? kind === 'read' || kind === 'edit'
            : false
      const entry = { rpcId, options: params?.options }
      if (automatic) return answer(entry, true)
      const requestId = String(rpcId)
      pending.set(requestId, entry)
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
      answer(entry, command.decision === 'accept')
      pending.delete(command.requestId)
      projection.observe({ method: 'serverRequest/resolved', params: { requestId: command.requestId } })
    },
    resolveAll(decision) {
      for (const [requestId, entry] of pending) {
        answer(entry, decision === 'accept')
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
    if (row.type === 'assistant' && block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
      if (!turn.items.some(item => item.id === id)) {
        turn.items.push({ type: 'reasoning', id, summary: [], content: [block.thinking], at })
      }
    }
    if (row.type === 'assistant' && block.type === 'text' && block.text) {
      if (!turn.items.some(item => item.id === id)) {
        turn.items.push({ type: 'agentMessage', id, text: block.text, streaming: false, at })
      }
    }
    if (row.type === 'assistant' && block.type === 'tool_use' && !calls.has(block.id)) {
      const subagent = block.name === 'invoke_subagent'
      const item = {
        type: subagent ? 'providerSubagent'
          : block.name === 'Bash' && typeof block.input?.command === 'string'
            ? 'commandExecution' : 'claudeTool',
        id,
        tool: block.name,
        arguments: block.input,
        command: block.input?.command,
        output: '',
        aggregatedOutput: '',
        status: 'inProgress',
        at,
        ...(subagent ? {
          title: (typeof block.input?.Role === 'string' && block.input.Role.trim()) ||
            (typeof block.input?.TypeName === 'string' && block.input.TypeName.trim()) ||
            'Subagent',
          prompt: typeof block.input?.Prompt === 'string' ? block.input.Prompt : '',
          model: typeof block.input?.Model === 'string' && block.input.Model && block.input.Model !== 'inherit' ? block.input.Model : null,
          startedAtMs: Date.parse(at) || Date.now(),
        } : {}),
      }
      calls.set(block.id, item)
      turn.items.push(item)
    }
    if (row.type === 'user' && block.type === 'tool_result') {
      const item = calls.get(block.tool_use_id)
      if (item) {
        const output = typeof block.content === 'string' ? block.content : textOf(block.content ?? [])
        item.status = block.is_error ? 'failed' : 'completed'
        if (item.type === 'providerSubagent') {
          item.at = at
          item.completedAtMs = Date.parse(at) || Date.now()
        }
        setCompactOutput(item, output, Boolean(block.is_error))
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
function resolveAppDataDir(base, conversationId, preferred, fileSets) {
  for (const candidate of [...new Set([preferred, 'antigravity-cli', 'antigravity'].filter(Boolean))]) {
    const files = fileSets?.get(candidate)
    if (files) {
      if (files.has(conversationId + '.db') || files.has(conversationId + '.pb')) return candidate
      continue
    }
    const conversations = join(base, candidate, 'conversations')
    if (existsSync(join(conversations, conversationId + '.db')) ||
        existsSync(join(conversations, conversationId + '.pb'))) return candidate
  }
  return preferred
}

async function readConversationSets(base) {
  const sets = new Map()
  await Promise.all(['antigravity-cli', 'antigravity'].map(async (dir) => {
    const names = await readdir(join(base, dir, 'conversations')).catch(() => [])
    sets.set(dir, new Set(names))
  }))
  return sets
}

function readDbRows(dbPath, base = dirname(dbPath), fileSets = null) {
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare(`
      SELECT conversation_id, parent_conversation_id, title, preview, workspace_uris, status,
             last_modified_time, last_user_input_time, app_data_dir
      FROM conversation_summaries
      WHERE killed = 0
      ORDER BY last_modified_time DESC
      LIMIT 300
    `).all()
    const childCounts = new Map()
    const childTasks = new Map()
    try {
      const activeChildren = db.prepare(`
        SELECT conversation_id, parent_conversation_id, title
        FROM conversation_summaries
        WHERE parent_conversation_id != '' AND parent_conversation_id IS NOT NULL
          AND killed = 0
          AND UPPER(status) LIKE '%RUNNING%'
      `).all()
      for (const child of activeChildren) {
        const pid = child.parent_conversation_id
        if (typeof pid !== 'string' || !uuid.test(pid)) continue
        const key = prefix + pid
        childCounts.set(key, (childCounts.get(key) ?? 0) + 1)
        const list = childTasks.get(key) ?? []
        const hasChildUuid = typeof child.conversation_id === 'string' && uuid.test(child.conversation_id)
        const taskId = hasChildUuid
          ? child.conversation_id
          : `subagent:${list.length + 1}`
        const description = typeof child.title === 'string' && child.title.trim() ? child.title.trim() : undefined
        list.push({
          taskId,
          kind: 'subagent',
          ...(hasChildUuid ? { childThreadId: prefix + child.conversation_id } : {}),
          ...(description ? { description } : {}),
        })
        childTasks.set(key, list)
      }
    } catch {}
    const map = new Map()
    for (const row of rows) {
      const cid = row.conversation_id
      if (typeof cid !== 'string' || !uuid.test(cid)) continue
      const pid = typeof row.parent_conversation_id === 'string' && uuid.test(row.parent_conversation_id)
        ? prefix + row.parent_conversation_id
        : null
      const cwd = parseWorkspaceCwd(row.workspace_uris)
      if (!cwd) continue
      const updatedAtMs = Date.parse(row.last_modified_time)
      // Date.parse interprets Antigravity's year-one sentinel as 2001 on Node.
      const userInputMs = /^0001-/.test(row.last_user_input_time) ? NaN : Date.parse(row.last_user_input_time)
      const createdAtMs = Number.isFinite(userInputMs) && userInputMs > 0 ? userInputMs : updatedAtMs
      if (!Number.isFinite(updatedAtMs)) continue
      map.set(prefix + cid, {
        id: prefix + cid,
        conversationId: cid,
        parentThreadId: pid,
        childStatus: /ERROR|FAILED/i.test(row.status) ? 'failed'
          : /CANCEL/i.test(row.status) ? 'interrupted' : 'completed',
        appDataDir: resolveAppDataDir(base, cid,
          (typeof row.app_data_dir === 'string' && row.app_data_dir.trim()) || 'antigravity', fileSets),
        cwd,
        title: (typeof row.title === 'string' && row.title.trim()) ||
          (typeof row.preview === 'string' && row.preview.trim().replace(/\s+/g, ' ').slice(0, 120)) ||
          'Antigravity',
        preview: typeof row.preview === 'string' ? row.preview.trim() : '',
        ideRunning: typeof row.status === 'string' && row.status.toUpperCase().includes('RUNNING'),
        activeSubagentCount: childCounts.get(prefix + cid) ?? 0,
        activeSubagentTasks: childTasks.get(prefix + cid) ?? [],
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
  let currentAgentItem = null, currentThoughtItem = null
  const calls = new Map()
  const users = []
  let group = { agent: [], tool: [], lastAt: fallbackTs }
  for (const step of timeline ?? []) {
    if (step.kind === 'user') {
      group = { agent: [], tool: [], lastAt: step.at }
      users.push({ ...step, group })
    } else {
      group[step.kind]?.push(step)
      group.lastAt = Math.max(group.lastAt, step.at)
    }
  }
  group = { agent: [], tool: [], lastAt: fallbackTs }
  const taken = { user: 0, agent: 0, tool: 0 }
  let seq = 0

  // Pair each replayed update with the stored step that produced it so history keeps real times.
  const atOf = (kind, text, callId) => {
    const list = kind === 'user' ? users : group[kind]
    let index = taken[kind]
    if (callId || text) {
      const match = list.findIndex((step, position) => position >= index &&
        (callId ? step.callId === callId : step.text === text))
      if (match !== -1) index = match
    }
    const step = list[index]
    if (kind === 'user') {
      group = step?.group ?? { agent: [], tool: [], lastAt: fallbackTs }
      taken.agent = taken.tool = 0
    }
    // ACP can combine multiple saved messages or emit extra reasoning chunks.
    // Missing timestamps must stay within this user turn.
    if (!step) return new Date(group.lastAt * 1000).toISOString()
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
        currentThoughtItem = null
      }
      lastKind = 'user_message_chunk'
    } else if (kind === 'agent_thought_chunk') {
      const text = update.content?.type === 'text' && typeof update.content.text === 'string'
        ? update.content.text : ''
      if (!text) continue
      const turn = ensureTurn()
      if (lastKind === 'agent_thought_chunk' && currentThoughtItem) {
        currentThoughtItem.content[0] += text
      } else {
        const idx = ++seq
        currentThoughtItem = {
          type: 'reasoning',
          id: `${threadId}:acp-thought:${idx}`,
          summary: [],
          content: [text],
          at: atOf('agent'),
        }
        turn.items.push(currentThoughtItem)
      }
      currentAgentItem = null
      lastKind = 'agent_thought_chunk'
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
      currentThoughtItem = null
      lastKind = 'agent_message_chunk'
    } else if (kind === 'tool_call' || kind === 'tool_call_update') {
      const turn = ensureTurn()
      applyAcpToolUpdate(turn, update, calls, atOf('tool', null, update.toolCallId),
        id => `${threadId}:acp-tool:${id}`)
      currentAgentItem = null
      currentThoughtItem = null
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

// `session/load` rewrites the conversation's summary row from the replayed history, which
// resets a summary that the IDE currently reports as RUNNING to IDLE (and its old
// timestamps). Replaying against a disposable copy keeps opening a running chat from ending
// its status; credentials are linked from the real Gemini dir so login still works.
export function createHistorySandbox(conversationId, appDataDir, sourceDir) {
  let root
  try {
    root = mkdtempSync(join(tmpdir(), 'mobilelink-agy-history-'))
    const geminiDir = join(root, '.gemini')
    const dataDir = join(geminiDir, appDataDir || 'antigravity')
    const conversations = join(dataDir, 'conversations')
    mkdirSync(conversations, { recursive: true, mode: 0o700 })
    for (const suffix of ['.db', '.db-wal', '.pb']) {
      const source = join(sourceDir, conversationId + suffix)
      if (existsSync(source)) copyFileSync(source, join(conversations, conversationId + suffix))
    }
    const realGemini = dirname(dirname(sourceDir))
    for (const name of ['oauth_creds.json', 'google_accounts.json', 'installation_id']) {
      const source = join(realGemini, name)
      if (existsSync(source)) symlinkSync(source, join(geminiDir, name))
    }
    for (const name of ['installation_id', 'antigravity_state.pbtxt']) {
      const source = join(dirname(sourceDir), name)
      if (existsSync(source)) symlinkSync(source, join(dataDir, name))
    }
    return { root, geminiDir }
  } catch {
    if (root) rmSync(root, { recursive: true, force: true })
    return null
  }
}

async function createHistorySandboxAsync(conversationId, appDataDir, sourceDir) {
  let root
  try {
    root = await mkdtemp(join(tmpdir(), 'mobilelink-agy-history-'))
    const geminiDir = join(root, '.gemini')
    const dataDir = join(geminiDir, appDataDir || 'antigravity')
    const conversations = join(dataDir, 'conversations')
    await mkdir(conversations, { recursive: true, mode: 0o700 })
    await Promise.all(['.db', '.db-wal', '.pb'].map(async (suffix) => {
      const source = join(sourceDir, conversationId + suffix)
      await copyFile(source, join(conversations, conversationId + suffix)).catch(() => {})
    }))
    const realGemini = dirname(dirname(sourceDir))
    await Promise.all([
      ...['oauth_creds.json', 'google_accounts.json', 'installation_id'].map(async (name) => {
        const source = join(realGemini, name)
        await stat(source).then(() => symlink(source, join(geminiDir, name)), () => {})
      }),
      ...['installation_id', 'antigravity_state.pbtxt'].map(async (name) => {
        const source = join(dirname(sourceDir), name)
        await stat(source).then(() => symlink(source, join(dataDir, name)), () => {})
      }),
    ])
    return { root, geminiDir }
  } catch {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
    return null
  }
}

async function loadAcpHistory(binary, launch, threadId, conversationId, cwd, appDataDir, fallbackTs, timeline = null, signal = null, onModel = null, sourceDir = null) {
  if (signal?.aborted) return null
  let sandbox = sourceDir ? await createHistorySandboxAsync(conversationId, appDataDir, sourceDir) : null
  if (signal?.aborted) {
    if (sandbox) void rm(sandbox.root, { recursive: true, force: true }).catch(() => {})
    return null
  }
  return await new Promise((resolve) => {
    let settled = false
    let buf = ''
    let child
    const updates = []
    const build = () => {
      if (!updates.length) return null
      try { return buildTurnsFromAcpUpdates(threadId, updates, fallbackTs, timeline) }
      catch { return null }
    }
    const finish = (turns) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (child) terminateChild(child)
      if (sandbox) {
        const root = sandbox.root
        sandbox = null
        void rm(root, { recursive: true, force: true }).catch(() => {})
      }
      resolve(turns)
    }
    const abort = () => finish(null)
    const timer = setTimeout(() => finish(build()), 10_000)
    timer.unref?.()
    if (signal?.aborted) {
      finish(null)
      return
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      const args = ['acp', '--stdio', '--app-data-dir', appDataDir || 'antigravity',
        ...(sandbox ? ['--gemini-dir', sandbox.geminiDir] : [])]
      child = launch(binary, args, { cwd: cwd || homedir(), env: process.env, stdio: ['pipe', 'pipe', 'ignore'] })
      if (!child?.stdout || !child?.stdin) return finish(null)
      child.stdin.on('error', () => finish(null))
      child.once('error', () => finish(null))
      child.once('close', () => finish(build()))
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString()
        let start = 0
        let nl
        while ((nl = buf.indexOf('\n', start)) !== -1) {
          const line = buf.slice(start, nl)
          start = nl + 1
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
            const detected = parseModelId(msg.result?.models?.currentModelId)
            if (detected) onModel?.(detected)
            finish(updates.length ? build() : [])
          }
        }
        if (start > 0) buf = buf.slice(start)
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
  configuredBinary = (process.env.MOBILELINK_ANTIGRAVITY_BIN ?? process.env.MOBILECODEX_ANTIGRAVITY_BIN),
  launch = spawn,
  acpHandshakeTimeoutMs = 30_000,
  acpPromptIdleTimeoutMs = 10 * 60_000,
  hubDaemonDirs = [join(home, 'daemon')],
  hubRequestImpl,
  hubPidAlive,
  hubPollIntervalMs = 150,
  hubDeliveryTimeoutMs = 15_000,
  hubTurnIdleTimeoutMs = 10 * 60_000,
} = {}) {
  const paths = [
    join(homedir(), '.gemini/antigravity/bin'),
    join(homedir(), '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...(process.env.PATH ?? '').split(':'),
  ]
  const candidates = (configuredBinary
    ? [configuredBinary]
    : paths.filter(isAbsolute).map(dir => join(dir, 'agy'))).filter(isAbsolute)
  const checks = await Promise.all(
    candidates.map(async candidate => (
      await stat(candidate).then(info => info.isFile(), () => false) &&
      await access(candidate, constants.X_OK).then(() => true, () => false)
    ) ? candidate : null),
  )
  const binary = checks.find(Boolean)
  if (!binary) return null

  const directory = join(state, 'antigravity')
  const usageLogPath = join(directory, 'usage.jsonl')
  const modelsCachePath = join(directory, 'models.json')
  function readCachedModels() {
    try {
      const parsed = JSON.parse(readFileSync(modelsCachePath, 'utf8'))
      if (!Array.isArray(parsed?.models) || !parsed.models.length) return null
      const lookup = new Map(Array.isArray(parsed.lookup) ? parsed.lookup : [])
      return { models: parsed.models, lookup }
    } catch {
      return null
    }
  }
  function writeCachedModels(next) {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      writeFileSync(modelsCachePath, JSON.stringify({
        models: next.models,
        lookup: [...next.lookup.entries()],
        updatedAt: timestamp(),
      }), { mode: 0o600 })
    } catch {}
  }
  const cachedModels = launch === spawn ? readCachedModels() : null
  const discovered = cachedModels
    ? null
    : (launch === spawn ? await discoverModels(binary, launch).catch(() => null) : null)
  if (discovered?.models?.length) writeCachedModels(discovered)
  const initialModels = cachedModels ?? discovered
  let models = initialModels?.models ?? [fallbackModel]
  let modelLookup = initialModels?.lookup ?? new Map()
  let defaultModel = models.find(entry => entry.isDefault) ?? models[0]
  let modelsDiscovered = Boolean(discovered)
  let modelRefresh = null
  const modelRetryDelay = 30_000
  let modelsRetryAt = initialModels ? 0 : Date.now() + modelRetryDelay
  const providerListeners = new Set()
  const buildProviderInfo = () => ({
    instanceId: driver,
    driver,
    displayName: 'Antigravity',
    supportedRuntimeModes: runtimeModes,
    enabled: true,
    installed: true,
    version: null,
    status: 'ready',
    auth: { status: 'unknown' },
    checkedAt: timestamp(),
    models,
  })
  function refreshModels(force = false) {
    if (launch !== spawn) return Promise.resolve()
    if (!force && modelsDiscovered) return Promise.resolve()
    if (!force && Date.now() < modelsRetryAt) return Promise.resolve()
    if (modelRefresh) return modelRefresh
    modelRefresh = discoverModels(binary, launch).then((next) => {
      if (!next?.models?.length) {
        modelsRetryAt = Date.now() + modelRetryDelay
        return
      }
      models = next.models
      modelLookup = next.lookup
      defaultModel = models.find(entry => entry.isDefault) ?? models[0]
      modelsDiscovered = true
      modelsRetryAt = 0
      writeCachedModels(next)
      const info = buildProviderInfo()
      for (const listener of providerListeners) listener(info)
    }).catch(() => { modelsRetryAt = Date.now() + modelRetryDelay }).finally(() => { modelRefresh = null })
    return modelRefresh
  }
  if (cachedModels) void refreshModels(true)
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
  let revision = 0
  const store = createSessionStore({
    directory, prefix, isId: id => uuid.test(id), onSave: () => { revision++ },
  })
  const overrides = store.overrides

  const { notify, follow, onCatalogChange } = createBridgeSubscriptions()
  const hub = createAntigravityHub({
    daemonDirs: hubDaemonDirs,
    ...(hubRequestImpl ? { requestImpl: hubRequestImpl } : {}),
    ...(hubPidAlive ? { pidAlive: hubPidAlive } : {}),
  })
  const active = new Map()
  const acpHistories = new Map()
  const replayRetryTimers = new Map()
  const acpSessionModels = new Map()
  const conversationMetaCache = new Map()
  let recentModelIds = new Set()
  function conversationMeta(conversationId, appDataDir) {
    if (!conversationId) return null
    const file = join(dirname(home), appDataDir || 'antigravity', 'conversations', `${conversationId}.db`)
    let info
    try { info = statSync(file) } catch { return null }
    let wal = null
    try { wal = statSync(`${file}-wal`) } catch {}
    const key = `${info.mtimeMs}:${info.size}:${wal?.mtimeMs ?? 0}:${wal?.size ?? 0}`
    const cached = conversationMetaCache.get(file)
    if (cached?.key === key) return cached.meta
    const meta = readConversationMeta(file)
    conversationMetaCache.set(file, { key, meta })
    if (conversationMetaCache.size > 512)
      conversationMetaCache.delete(conversationMetaCache.keys().next().value)
    return meta
  }
  function setSessionModel(convId, threadId, modelInfo) {
    if (!convId || !modelInfo?.model) return
    const prev = acpSessionModels.get(convId)
    if (prev?.model === modelInfo.model && prev?.effort === modelInfo.effort) return
    acpSessionModels.delete(convId)
    acpSessionModels.set(convId, modelInfo)
    if (acpSessionModels.size > 512) acpSessionModels.delete(acpSessionModels.keys().next().value)
    revision++
    if (threadId) notify(threadId, true)
  }
  const historyCacheDir = join(directory, 'history-cache')
  function defaultEffortFor(slug) {
    const entry = models.find(item => item.slug === slug)
    const opts = entry?.capabilities?.optionDescriptors?.[0]?.options ?? []
    return opts.find(opt => opt.isDefault)?.id ?? opts.find(opt => opt.id === 'medium')?.id ?? opts[0]?.id
  }
  async function readHistoryCache(conversationId, version) {
    try {
      const parsed = JSON.parse(await readFile(join(historyCacheDir, `${conversationId}.json`), 'utf8'))
      if (parsed?.version === version && Array.isArray(parsed.turns) && parsed.turns.length > 0) {
        return { turns: parsed.turns, modelSelection: parsed.modelSelection ?? null }
      }
    } catch {}
    return null
  }
  // First paint uses the previous load even when the stored conversation moved on; the
  // authoritative replay finishes in the background and pushes an update.
  async function readHistoryCacheAny(conversationId) {
    try {
      const parsed = JSON.parse(await readFile(join(historyCacheDir, `${conversationId}.json`), 'utf8'))
      if (Array.isArray(parsed?.turns) && parsed.turns.length > 0) return parsed
    } catch {}
    return null
  }
  async function writeHistoryCache(conversationId, version, turns, modelSelection = null) {
    if (!Array.isArray(turns) || turns.length === 0) return
    try {
      await mkdir(historyCacheDir, { recursive: true, mode: 0o700 })
      await writeFile(
        join(historyCacheDir, `${conversationId}.json`),
        JSON.stringify({ version, turns, ...(modelSelection ? { modelSelection } : {}) }),
        { mode: 0o600 },
      )
    } catch {}
  }
  let dbSessions = new Map(), ideRunState = new Map(), dbVersion = '', indexedAt = -Infinity, indexing
  const dbWatchers = new Map()
  let closed = false

  function ensureDbWatchers(dirs) {
    if (closed) return
    for (const dir of dirs) {
      if (!dir || dbWatchers.has(dir)) continue
      try {
        if (!existsSync(dir)) continue
        const entry = { watchers: [], debounce: null }
        const schedule = () => {
          if (closed || entry.debounce) return
          entry.debounce = setTimeout(async () => {
            entry.debounce = null
            if (closed) return
            const prevVersion = dbVersion
            await index(true).catch(() => {})
            if (dbVersion !== prevVersion) {
              revision++
              notify(null, true)
            }
          }, 150)
          entry.debounce.unref?.()
        }
        entry.close = () => {
          if (dbWatchers.get(dir) !== entry) return
          dbWatchers.delete(dir)
          clearTimeout(entry.debounce)
          for (const watcher of entry.watchers) { try { watcher.close() } catch {} }
        }
        const dirWatcher = watchFs(dir, { persistent: false }, (_event, filename) => {
          if (filename && !String(filename).startsWith('conversation_summaries.db')) return
          schedule()
        })
        dirWatcher.on('error', entry.close)
        entry.watchers.push(dirWatcher)
        const dbFile = join(dir, 'conversation_summaries.db')
        if (existsSync(dbFile)) {
          try {
            const fileWatcher = watchFs(dbFile, { persistent: false }, () => schedule())
            fileWatcher.on('error', entry.close)
            entry.watchers.push(fileWatcher)
          } catch {}
        }
        dbWatchers.set(dir, entry)
      } catch {}
    }
  }

  async function index(force = false) {
    if (!force && Date.now() - indexedAt < 1500) return dbSessions
    indexing ??= (async () => {
      const base = dirname(home)
      ensureDbWatchers([home, join(base, 'antigravity-cli')])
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
        const fileSets = await readConversationSets(base)
        const merged = new Map()
        for (const entry of present) {
          for (const [id, row] of readDbRows(entry.path, base, fileSets)) {
            const existing = merged.get(id)
            if (!existing || row.updatedAt > existing.updatedAt) merged.set(id, row)
          }
        }
        const previous = dbSessions
        dbSessions = merged
        // The summary may switch to idle after the last conversation file write.
        for (const id of followers.keys()) {
          const key = prefix + (overrides.get(id)?.conversationId ?? sessionId(id))
          if (previous.get(key)?.ideRunning !== merged.get(key)?.ideRunning) notify(id, false)
        }
        dbVersion = nextVersion
        recentModelIds = new Set([...merged.entries()]
          .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
          .slice(0, 12)
          .map(([id]) => id))
      }
      indexedAt = Date.now()
      return dbSessions
    })().finally(() => { indexing = undefined })
    return indexing
  }

  // Share the task view across catalog and detail reads only for this Hub
  // generation and this exact database snapshot. Never cache the step payloads.
  const hubTasks = new Map()
  function liveBackgroundTasks(convId, meta) {
    const started = hub.startedAtMs()
    if (!convId || started == null) return []
    const cached = hubTasks.get(convId)
    if (cached?.started === started && cached.meta === meta) return cached.tasks
    return (meta?.backgroundTasks ?? [])
      .filter(task => task.createdAtMs == null || task.createdAtMs >= started - 5_000)
      .map(({ createdAtMs, ...task }) => task)
  }
  function rememberHubTasks(id, convId, meta, steps) {
    const started = hub.startedAtMs()
    if (started == null || !steps.length) return
    const previous = liveBackgroundTasks(convId, meta)
    const tasks = collectActiveBackgroundTasks(steps, {
      minCreatedAtMs: started - 5_000, initialTasks: previous,
    })
    if (!previous.length && !tasks.length) return
    hubTasks.delete(convId)
    hubTasks.set(convId, { started, meta, tasks })
    if (hubTasks.size > 128) hubTasks.delete(hubTasks.keys().next().value)
    if (!active.has(id) && JSON.stringify(previous) !== JSON.stringify(tasks)) {
      revision++
      notify(id, true)
    }
  }

  function session(id, detailed = false) {
    if (!isAntigravityThread(id) || !uuid.test(sessionId(id))) return null
    const data = overrides.get(id)
    const dbRow = dbSessions.get(prefix + (data?.conversationId ?? sessionId(id)))
    if (!data && !dbRow) return null
    const convId = data?.conversationId ?? dbRow?.conversationId ?? null
    const sessionModel = convId ? acpSessionModels.get(convId) : null
    const meta = convId && (detailed || dbRow?.ideRunning || hubTasks.has(convId) || recentModelIds.has(prefix + convId))
      ? conversationMeta(convId, dbRow?.appDataDir ?? 'antigravity-cli')
      : null
    const last = data?.last
    const desktopNewer = dbRow && (!last || seconds(dbRow.latestUserMessageAt) > seconds(last.endedAt ?? last.at))
    const useOverride = (data?.model || data?.effort) && !isWorkerModel(data?.model) &&
      (active.has(id) || !dbRow || seconds(data.modelSelectedAt ?? data.updatedAt) >= seconds(dbRow.latestUserMessageAt) ||
        meta?.workerModel || (!desktopNewer && !meta?.model))
    // A completed phone turn supersedes older IDE run and child status.
    const liveDesktop = last?.endedAt && dbRow?.updatedAt <= seconds(last.endedAt) ? null : dbRow
    const selection = useOverride ? data : meta?.model ?? (isWorkerModel(sessionModel?.model) ? null : sessionModel)
    const model = selection?.model ?? defaultModel.slug
    const reasoningEffort = selection?.effort ?? defaultEffortFor(model)
    return {
      id,
      conversationId: convId,
      parentThreadId: dbRow?.parentThreadId ?? null,
      appDataDir: dbRow?.appDataDir ?? 'antigravity-cli',
      cwd: dbRow?.cwd ?? data.cwd,
      name: data?.title ?? dbRow?.title ?? data?.last?.text?.trim().replace(/\s+/g, ' ').slice(0, 120) ?? 'Antigravity',
      preview: dbRow?.preview ?? '',
      ideRunning: Boolean(liveDesktop?.ideRunning),
      dbUpdatedAt: dbRow?.updatedAt ?? 0,
      activeSubagentCount: Math.max(active.get(id)?.activeSubagentCount ?? 0, liveDesktop?.activeSubagentCount ?? 0),
      pendingBackgroundTasks: [
        ...(liveDesktop?.activeSubagentTasks ?? []),
        ...(dbRow?.appDataDir === 'antigravity' ? liveBackgroundTasks(convId, meta) : []),
      ],
      providerInstanceId: driver,
      model,
      reasoningEffort,
      runtimeMode: data?.runtimeMode ?? defaultRuntimeMode,
      createdAt: dbRow?.createdAt ?? seconds(data.createdAt),
      updatedAt: Math.max(dbRow?.updatedAt ?? 0, data ? seconds(data.updatedAt) : 0),
      gitInfo: {},
      latestUserMessageAt: desktopNewer ? dbRow.latestUserMessageAt : last?.at ?? null,
      meta,
      data,
      running: active.get(id),
    }
  }
  async function lookup(id) {
    // Local overrides can outlive the shell index; resolve the summary row before using
    // its appDataDir, or IDE conversations fall back to the CLI directory.
    if (!active.has(id)) await index()
    const row = session(id, true)
    if (!row) throw Error('Antigravity session is unavailable')
    return row
  }
  function resolveIdeRunTiming(row, at) {
    const prev = ideRunState.get(row.id)
    const userInput = typeof row.latestUserMessageAt === 'string' && row.latestUserMessageAt
      && Date.parse(row.latestUserMessageAt) <= row.updatedAt * 1000
      ? row.latestUserMessageAt
      : null
    let startedAt = userInput ?? at
    if (row.ideRunning) {
      if (!prev) {
        startedAt = userInput ?? at
      } else if (!prev.running) {
        startedAt = userInput && userInput !== prev.userInputAt ? userInput : at
      } else {
        startedAt = prev.startedAt
        if (userInput && userInput !== prev.userInputAt) {
          const userMs = Date.parse(userInput)
          const prevMs = Date.parse(prev.startedAt)
          if (Number.isFinite(userMs) && Number.isFinite(prevMs) && userMs - prevMs >= 15_000) {
            startedAt = userInput
          }
        }
      }
      ideRunState.delete(row.id)
      ideRunState.set(row.id, {
        running: true,
        startedAt,
        userInputAt: userInput ?? prev?.userInputAt ?? null,
      })
      if (ideRunState.size > 512) ideRunState.delete(ideRunState.keys().next().value)
      return startedAt
    }
    if (prev?.running && (!userInput || userInput === prev.userInputAt)) {
      startedAt = prev.startedAt
    }
    ideRunState.delete(row.id)
    ideRunState.set(row.id, {
      running: false,
      startedAt,
      userInputAt: userInput ?? prev?.userInputAt ?? null,
    })
    if (ideRunState.size > 512) ideRunState.delete(ideRunState.keys().next().value)
    return startedAt
  }
  function ideRun(row) {
    if (row.running || !row.conversationId || !row.updatedAt) return null
    const at = new Date(row.updatedAt * 1000).toISOString()
    const startedAt = resolveIdeRunTiming(row, at)
    const last = row.data?.last
    if (last && !row.ideRunning && seconds(row.latestUserMessageAt) <= seconds(last.endedAt ?? last.at)) return null
    const key = Math.floor(seconds(startedAt)) || Math.floor(row.updatedAt)
    return { id: `${row.id}:ide:${key}`, startedAt, at }
  }
  function applySummary(thread, row, desktop = ideRun(row)) {
    thread.runtimeMode = row.runtimeMode ?? defaultRuntimeMode
    if (row.appDataDir === 'antigravity' && !row.data?.runtimeMode) thread.runtimeModeInherited = true
    thread.pendingBackgroundTasks = !row.running && (row.pendingBackgroundTasks?.length ?? 0) > 0
      ? row.pendingBackgroundTasks
      : []
    applyRunSummary(thread, row, { activeSubagents: row.activeSubagentCount ?? 0, resultFallback: false })
    if (desktop) {
      thread.latestRunId = desktop.id
      thread.latestRunStartedAt = desktop.startedAt
      if (row.ideRunning) {
        thread.activeRunId = thread.latestRunId
        thread.latestRunCompletedAt = null
        thread.status = 'running'
      } else {
        thread.activeRunId = null
        thread.latestRunCompletedAt = desktop.at
        thread.status = 'completed'
      }
    } else if (!row.running && row.data?.last?.endedAt && !row.ideRunning &&
        row.data.last.status === 'completed' && row.dbUpdatedAt > seconds(row.data.last.endedAt)) {
      thread.latestRunCompletedAt = new Date(row.dbUpdatedAt * 1000).toISOString()
    }
    const meta = row.meta
    // An IDE ask_question ends the turn but leaves the agent waiting for the user.
    if (!row.running && meta?.ask) {
      thread.latestRunId = thread.latestRunId || `${row.id}:ask:${meta.ask.callId}`
      thread.latestRunStartedAt = thread.latestRunStartedAt ||
        new Date(row.updatedAt * 1000).toISOString()
      thread.activeRunId = thread.latestRunId
      thread.latestRunCompletedAt = null
      thread.status = 'running'
      thread.blockedOnThreadWait = true
    }
  }
  async function catalog(archived = false) {
    await index()
    if (hub.startedAtMs() == null) {
      const hasCandidateBgTask = [...recentModelIds].some((id) => {
        const dbRow = dbSessions.get(id)
        if (dbRow?.appDataDir !== 'antigravity' || dbRow.parentThreadId) return false
        const meta = conversationMeta(dbRow.conversationId, dbRow.appDataDir)
        return Boolean(meta?.backgroundTasks?.length)
      })
      if (hasCandidateBgTask) {
        await hub.ensureConnected().catch(() => null)
      }
    }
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
      if (!row || row.parentThreadId || Boolean(row.data?.archivedAt) !== archived) continue
      const hasDb = dbSessions.has(id)
      if (!hasDb && !row.data?.last && !row.data?.queue.length && !(row.data?.turns?.length)) continue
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

  async function start(id, direct = null) {
    if (active.has(id)) return
    const row = direct?.row ?? await lookup(id)
    const [next, ...queue] = direct ? [direct.next, ...(row.data?.queue ?? [])] : (row.data?.queue ?? [])
    if (!next || row.data?.held || row.data?.last?.status === 'running' || active.has(id)) return
    const job = { ...next, at: timestamp(), status: 'running' }
    const turn = turnFor(id, job.id, job.text, job.at)
    turn.status = 'inProgress'
    turn.completedAt = null
    const running = { job, turn, partial: '', thought: '', calls: new Map(), activeSubagentCount: 0 }
    active.set(id, running)
    try { update(id, row, { queue, ...(direct ? { accepted: direct.accepted } : {}), last: job }) }
    catch (error) { active.delete(id); throw error }

    let acpTimer
    let result, done = Promise.resolve(1), code, failed = false, cancelled = false, turnUsage = null, stderrTail = ''
    let remoteConversationId = row.conversationId ?? row.data?.conversationId ?? null

    try {
      const promptText = promptWithImages(job)
      const knownModel = row.meta?.model && models.some(m => m.slug === row.model)
      const explicitModel = !isWorkerModel(row.data?.model) && (row.data?.model || row.data?.effort)
      const resolvedModel = (explicitModel || knownModel)
        ? resolveCliModel(row.model, row.reasoningEffort)
        : null
      const runtimeMode = row.data?.runtimeMode ?? (row.appDataDir === 'antigravity' ? 'approval-required' : defaultRuntimeMode)
      const flushThought = () => {
        if (!running.thought.trim()) { running.thought = ''; return }
        turn.items.push({
          type: 'reasoning',
          id: 'antigravity-item:' + randomUUID(),
          summary: [],
          content: [running.thought.trimEnd()],
          at: timestamp(),
        })
        running.thought = ''
      }
      const flush = () => {
        flushThought()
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
      const syncSubagentCount = () => {
        const count = turn.items.filter(item => item.type === 'providerSubagent' && item.status === 'inProgress').length
        if (count === running.activeSubagentCount) return false
        running.activeSubagentCount = count
        revision++
        return true
      }
      let handledByHub = false
      // Hub has no per-message permission field. Explicit modes must use ACP,
      // which binds the same IDE conversation and can forward tool approvals.
      if (!row.data?.runtimeMode && remoteConversationId && row.appDataDir === 'antigravity') {
        const connectedHub = await hub.ensureConnected().catch(() => null)
        let baselineCount = null
        if (connectedHub) {
          try {
            baselineCount = await hub.getConversationStepCount(remoteConversationId)
          } catch (error) {
            // Only use ACP when the desktop is unreachable or does not own this conversation.
            if (error?.connectCode !== 'not_found' && error?.hubReached !== false) throw error
          }
        }
        if (baselineCount !== null) {
          handledByHub = true
          const requestedModelSlug = explicitModel && row.data?.model && row.data.model !== 'default' ? row.data.model : null
          const requestedEffort = row.data?.effort || (requestedModelSlug ? row.reasoningEffort : null)
          let modelEnum = null
          if (requestedModelSlug) {
            const mapped = await hub.resolveModelEnum(requestedModelSlug, requestedEffort).catch(() => null)
            if (!mapped?.enumModel) {
              failed = true
              result = {
                is_error: true,
                result: `Antigravity Hub does not recognize the selected model (${requestedModelSlug}${requestedEffort ? `-${requestedEffort}` : ''}).`,
              }
              done = Promise.resolve(1)
            } else {
              modelEnum = mapped.enumModel
            }
          } else if (knownModel && row.model && row.model !== 'default') {
            const mapped = await hub.resolveModelEnum(row.model, row.reasoningEffort).catch(() => null)
            modelEnum = mapped?.enumModel ?? null
          }

          if (!failed) {
            let hubCancelRequested = false
            let wakePoll = null
            const sleepPoll = ms => new Promise((resolve) => {
              const timer = setTimeout(() => { wakePoll = null; resolve() }, ms)
              timer.unref?.()
              wakePoll = () => { clearTimeout(timer); wakePoll = null; resolve() }
            })
            running.terminate = () => {
              hubCancelRequested = true
              wakePoll?.()
              void hub.cancelCascade(remoteConversationId).catch(() => {})
            }
            const baseUserItems = turn.items.slice(0, 1)
            const syncHubSteps = (stepSlice, finalize = false) => {
              const builtTurns = buildTurnsFromHubSteps(id, stepSlice, seconds(job.at))
              const builtItems = builtTurns.flatMap(entry => entry.items)
              if (finalize) {
                turn.items = [...baseUserItems, ...builtItems.map(item => (item.type === 'agentMessage' ? { ...item, streaming: false } : item))]
                running.thought = ''
                running.partial = ''
                return
              }
              const nextItems = [...baseUserItems]
              let nextThought = ''
              let nextPartial = ''
              for (let idx = 0; idx < builtItems.length; idx++) {
                const item = builtItems[idx]
                const isLast = idx === builtItems.length - 1
                if (isLast && item.type === 'agentMessage' && item.streaming) {
                  nextPartial = item.text
                  continue
                }
                nextItems.push(item)
              }
              const lastRaw = stepSlice.at(-1)
              if (lastRaw && String(lastRaw.type || '').toUpperCase().includes('PLANNER_RESPONSE') && isGeneratingStepStatus(lastRaw.status)) {
                const planner = lastRaw.plannerResponse ?? {}
                if (!nextPartial && typeof planner.thinking === 'string' && planner.thinking.trim()) {
                  const lastItem = nextItems.at(-1)
                  if (lastItem?.type === 'reasoning' && lastItem.content?.[0] === planner.thinking) {
                    nextItems.pop()
                  }
                  nextThought = planner.thinking
                }
              }
              turn.items = nextItems
              running.thought = nextThought
              running.partial = nextPartial
            }

            let dispatched = false
            try {
              await hub.sendUserMessage({
                cascadeId: remoteConversationId,
                text: promptText,
                modelEnum,
                clientMessageId: job.id,
              })
              dispatched = true
            } catch (error) {
              failed = true
              result = { is_error: true, result: error?.message || 'Antigravity Hub failed to accept the message.' }
              done = Promise.resolve(1)
            }

            if (dispatched) {
              const sentAt = Date.now()
              let lastProgressAt = sentAt
              let userStepIndex = -1
              let lastSignature = ''
              let consecutivePollErrors = 0
              let lastTrajectoryCheck = 0
              let trajStatus = ''
              const expectedTrimmed = promptText.trim()
              const rawTextTrimmed = (job.text ?? '').trim()

              while (!closed) {
                if (hubCancelRequested || running.stopping) {
                  cancelled = true
                  result = { is_error: false }
                  done = Promise.resolve(0)
                  break
                }
                let steps
                try {
                  ({ steps } = await hub.getTrajectorySteps(remoteConversationId, { stepOffset: baselineCount }))
                  consecutivePollErrors = 0
                } catch (error) {
                  consecutivePollErrors++
                  if (error?.code === 'HUB_STEPS_OVERSIZED' || consecutivePollErrors >= 5) {
                    failed = true
                    result = { is_error: true, result: error?.message || 'Antigravity Hub failed while streaming steps.' }
                    done = Promise.resolve(1)
                    break
                  }
                  await sleepPoll(hubPollIntervalMs)
                  continue
                }

                if (userStepIndex === -1) {
                  let earlyError = ''
                  for (let i = 0; i < steps.length; i++) {
                    const step = steps[i]
                    const stepType = String(step?.type || '').toUpperCase()
                    if (stepType.includes('USER_INPUT')) {
                      const text = extractStepUserText(step).trim()
                      if (text && (text === expectedTrimmed || text === rawTextTrimmed)) {
                        userStepIndex = i
                        // The status used for the delivery grace period predates
                        // this turn. Re-check it before deciding the turn ended.
                        trajStatus = ''
                        lastProgressAt = Date.now()
                        break
                      }
                    } else if (stepType.includes('ERROR_MESSAGE')) {
                      earlyError = extractStepError(step) || 'Antigravity returned an error.'
                    }
                  }
                  if (userStepIndex === -1) {
                    if (earlyError) {
                      failed = true
                      result = { is_error: true, result: earlyError }
                      done = Promise.resolve(1)
                      break
                    }
                    const elapsedMs = Date.now() - sentAt
                    if (elapsedMs >= hubDeliveryTimeoutMs) {
                      if (Date.now() - lastTrajectoryCheck >= 350 || !trajStatus) {
                        lastTrajectoryCheck = Date.now()
                        try {
                          const status = await hub.getTrajectoryStatus(remoteConversationId)
                          if (status) trajStatus = status
                        } catch {}
                      }
                      const cascadeBusy = /^(?:CASCADE_RUN_STATUS_)?(?:RUNNING|GENERATING|IN_PROGRESS|PENDING)$/i.test(trajStatus)
                      const maxDeliveryWaitMs = cascadeBusy
                        ? Math.min(hubTurnIdleTimeoutMs, Math.max(hubDeliveryTimeoutMs * 4, 60_000))
                        : hubDeliveryTimeoutMs
                      if (elapsedMs >= maxDeliveryWaitMs) {
                        failed = true
                        result = { is_error: true, result: 'Antigravity Hub did not confirm delivery of the message.' }
                        done = Promise.resolve(1)
                        break
                      }
                    }
                    await sleepPoll(hubPollIntervalMs)
                    continue
                  }
                }

                const turnSteps = steps.slice(userStepIndex + 1)
                syncHubSteps(turnSteps, false)
                const shellChanged = syncSubagentCount()
                const activeBackgroundTasks = collectActiveBackgroundTasks(turnSteps)
                const anyForegroundGenerating = turnSteps.some(
                  step => isGeneratingStepStatus(step?.status) && !isBackgroundTaskStep(step),
                )
                const backgroundProgress = turnSteps.flatMap(step => {
                  const progress = step?.taskDetails?.progress
                  return typeof progress === 'string' ? [[progress.length, progress.slice(-128)]] : []
                })
                const signature = JSON.stringify([
                  turnSteps.length,
                  turn.items.length,
                  running.thought.length,
                  running.partial.length,
                  turnSteps.at(-1)?.status ?? '',
                  turnSteps.at(-1)?.plannerResponse?.response?.length ?? 0,
                  activeBackgroundTasks.length,
                  backgroundProgress,
                ])
                if (signature !== lastSignature) {
                  lastSignature = signature
                  lastProgressAt = Date.now()
                  notify(id, shellChanged)
                }

                const errorStep = turnSteps.find(step => String(step?.type || '').toUpperCase().includes('ERROR_MESSAGE'))
                if (errorStep) {
                  syncHubSteps(turnSteps, true)
                  failed = true
                  result = { is_error: true, result: extractStepError(errorStep) || 'Antigravity returned an error.' }
                  done = Promise.resolve(1)
                  notify(id, syncSubagentCount())
                  break
                }

                const deliveryTimedOut = Date.now() - sentAt >= hubDeliveryTimeoutMs
                if (!anyForegroundGenerating && (turnSteps.length > 0 || deliveryTimedOut) &&
                    (Date.now() - lastTrajectoryCheck >= 350 || !trajStatus)) {
                  lastTrajectoryCheck = Date.now()
                  try {
                    const status = await hub.getTrajectoryStatus(remoteConversationId)
                    if (status) trajStatus = status
                  } catch {}
                }

                const statusUpper = trajStatus.toUpperCase()
                const explicitAbort = statusUpper.includes('CANCEL') || statusUpper.includes('ERROR') || statusUpper.includes('FAILED')
                if (isTerminalCascadeStatus(trajStatus) && !anyForegroundGenerating && (turnSteps.length > 0 || explicitAbort || deliveryTimedOut)) {
                  syncHubSteps(turnSteps, true)
                  rememberHubTasks(id, remoteConversationId, conversationMeta(remoteConversationId, row.appDataDir), turnSteps)
                  if (statusUpper.includes('CANCEL')) {
                    cancelled = true
                    result = { is_error: false }
                    done = Promise.resolve(0)
                  } else if (statusUpper.includes('ERROR') || statusUpper.includes('FAILED')) {
                    failed = true
                    result = { is_error: true, result: 'Antigravity Hub run ended with an error.' }
                    done = Promise.resolve(1)
                  } else {
                    result = { is_error: false }
                    done = Promise.resolve(0)
                  }
                  notify(id, syncSubagentCount())
                  break
                }

                if (Date.now() - lastProgressAt >= hubTurnIdleTimeoutMs) {
                  failed = true
                  result = { is_error: true, result: 'Antigravity Hub timed out waiting for a response.' }
                  done = Promise.resolve(1)
                  break
                }
                await sleepPoll(hubPollIntervalMs)
              }
            }
          }
        }
      }
      const useCliPrint = !handledByHub && runtimeMode === 'full-access' && (!remoteConversationId || row.appDataDir === 'antigravity-cli')
      if (handledByHub) {
        // Handled synchronously via Antigravity Desktop Hub above; never fall back to ACP after Hub dispatch.
      } else if (useCliPrint) {
        const args = [
          '--output-format', 'stream-json',
          '--dangerously-skip-permissions',
          ...(remoteConversationId ? ['--conversation', remoteConversationId] : []),
          ...(resolvedModel ? ['--model', resolvedModel] : []),
          ...(!resolvedModel && row.data?.effort ? ['--effort', row.data.effort] : []),
          '-p', promptText,
        ]
        const child = launch(binary, args, { cwd: row.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
        running.child = child
        running.terminate = () => terminateChild(child)
        if (!child?.stdout) throw Error('Antigravity CLI output unavailable')
        child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-1000) })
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
            if (['agent_thought', 'thinking', 'reasoning'].includes(step.step_type)) {
              const delta = step.text_delta ?? step.thought_delta ?? step.text
              if (typeof delta === 'string' && delta) {
                running.thought += delta
                notify(id, false)
              }
            } else if (step.step_type === 'agent_response' && typeof step.text_delta === 'string' && step.text_delta) {
              flushThought()
              running.partial += step.text_delta
              notify(id, false)
            } else if (['tool_call', 'tool_call_update', 'tool_use', 'tool_result'].includes(step.step_type) || step.tool_call) {
              flush()
              const toolUpdate = step.tool_call && typeof step.tool_call === 'object' ? step.tool_call : step
              applyAcpToolUpdate(turn, toolUpdate, running.calls, timestamp(),
                () => 'antigravity-item:' + randomUUID())
              notify(id, syncSubagentCount())
            }
            continue
          }
          if (event.event === 'result' && event.result) {
            if (event.result.usage && typeof event.result.usage === 'object') turnUsage = event.result.usage
            result = {
              is_error: event.result.status !== 'SUCCESS',
              result: event.result.response ?? event.result.error,
            }
            flushThought()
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
          let shellChanged = false
          if (event.type === 'result') {
            result = event
            flushThought()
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
            shellChanged = syncSubagentCount()
            if (event.type === 'assistant') {
              const messageBlocks = blocks(event.message)
              if (messageBlocks.some(block => block.type === 'thinking' && block.thinking)) running.thought = ''
              if (textOf(messageBlocks)) running.partial = ''
            }
          } else if (event.event?.delta?.type === 'thinking_delta' && typeof event.event.delta.thinking === 'string') {
            running.thought += event.event.delta.thinking
          } else if (event.event?.delta?.type === 'text_delta') {
            flushThought()
            running.partial += event.event.delta.text
          } else if (typeof event.text === 'string' && event.text) {
            flushThought()
            running.partial += event.text
          } else {
            continue
          }
          notify(id, shellChanged)
        }
      } else {
        // ACP keeps the session live for the turn so tool permission requests can reach the phone;
        // print mode cannot prompt and silently auto-denies guarded tools.
        const appDataDir = row.appDataDir || 'antigravity-cli'
        const acpArgs = [
          'acp', '--stdio', '--app-data-dir', appDataDir,
          ...(runtimeMode === 'full-access' ? ['--dangerously-skip-permissions'] : []),
        ]
        const child = launch(binary, acpArgs,
          { cwd: row.cwd, env: process.env, stdio: ['pipe', 'pipe', 'pipe'] })
        running.child = child
        running.terminate = () => terminateChild(child)
        if (!child?.stdout || !child?.stdin) throw Error('Antigravity ACP stdio unavailable')
        child.stdin.on('error', () => { failed = true })
        child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-1000) })
        const write = message => {
          try { child.stdin.write(JSON.stringify(message) + '\n') } catch { failed = true }
        }
        let session
        let awaitingPrompt = false
        const armTimeout = (stage, timeout) => {
          clearTimeout(acpTimer)
          acpTimer = setTimeout(() => {
            failed = true
            result = { is_error: true, result: `Antigravity ACP timed out during ${stage}.` }
            running.terminate()
          }, timeout)
          acpTimer.unref?.()
        }
        const request = (id, method, params) => {
          armTimeout(method, acpHandshakeTimeoutMs)
          write({ jsonrpc: '2.0', id, method, params })
        }
        const refreshPromptDeadline = () => {
          if (!awaitingPrompt) return
          if (running.permissions.summary()) clearTimeout(acpTimer)
          else armTimeout('session/prompt', acpPromptIdleTimeoutMs)
        }
        const sendPrompt = () => {
          awaitingPrompt = true
          refreshPromptDeadline()
          write({ jsonrpc: '2.0', id: 4, method: 'session/prompt',
            params: { sessionId: session, prompt: [{ type: 'text', text: promptText }] } })
        }
        running.permissions = acpPermissions(id, turn.id, write, runtimeMode)
        const respond = running.permissions.respond
        running.permissions.respond = command => {
          respond(command)
          refreshPromptDeadline()
        }
        running.terminate = () => {
          running.permissions?.resolveAll('decline')
          const cancelSessionId = session ?? remoteConversationId
          if (cancelSessionId) {
            write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: cancelSessionId } })
          }
          terminateChild(child)
        }
        done = new Promise(resolve => {
          let settled = false
          const finish = (exitCode) => { if (!settled) { settled = true; resolve(exitCode) } }
          child.once('error', () => { failed = true; finish(1) })
          child.once('close', finish)
        })
        request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} })
        for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
          const message = parse(line)
          if (!message || failed || running.stopping) continue
          if (message.method === 'session/update' && message.params?.update) {
            refreshPromptDeadline()
            const update = message.params.update
            if (update.sessionUpdate === 'agent_thought_chunk') {
              const text = update.content?.type === 'text' && typeof update.content.text === 'string'
                ? update.content.text : ''
              if (text) {
                running.thought += text
                notify(id, false)
              }
            } else if (update.sessionUpdate === 'agent_message_chunk') {
              const text = update.content?.type === 'text' && typeof update.content.text === 'string'
                ? update.content.text : ''
              if (text) {
                flushThought()
                running.partial += text
                notify(id, false)
              }
            } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
              flush()
              applyAcpToolUpdate(turn, update, running.calls, timestamp(),
                () => 'antigravity-item:' + randomUUID())
              notify(id, syncSubagentCount())
            }
            continue
          }
          if (message.method === 'session/request_permission') {
            running.permissions.request(message.id, message.params)
            refreshPromptDeadline()
            revision++
            notify(id, true)
            continue
          }
          if (message.id === 1) {
            if (message.error) {
              failed = true
              terminateChild(child)
            } else if (remoteConversationId) {
              request(2, 'session/resume', { sessionId: remoteConversationId, cwd: row.cwd, mcpServers: [] })
            } else {
              request(2, 'session/new', { cwd: row.cwd, mcpServers: [] })
            }
            continue
          }
          if (message.id === 2) {
            if (message.error && remoteConversationId) {
              failed = true
              result = { is_error: true, result: message.error.message || 'Antigravity could not resume this conversation.' }
              terminateChild(child)
              continue
            }
            session = message.result?.sessionId ?? remoteConversationId
            if (message.error || typeof session !== 'string' || !session) {
              failed = true
              terminateChild(child)
              continue
            }
            remoteConversationId = session
            const detectedSessionModel = parseModelId(message.result?.models?.currentModelId)
            if (detectedSessionModel) setSessionModel(remoteConversationId, id, detectedSessionModel)
            const currentModelId = message.result?.models?.currentModelId
            const modelId = resolvedModel ?? (isWorkerModel(currentModelId) ? null : currentModelId)
            if (modelId) {
              request(3, 'session/set_model', { sessionId: session, modelId })
            } else {
              sendPrompt()
            }
            continue
          }
          if (message.id === 3) {
            if (message.error) {
              failed = true
              result = { is_error: true, result: message.error.message || 'Antigravity rejected the selected model.' }
              terminateChild(child)
            } else {
              sendPrompt()
            }
            continue
          }
          if (message.id === 4) {
            awaitingPrompt = false
            clearTimeout(acpTimer)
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
            cancelled = !message.error && stop === 'cancelled'
            result = message.error
              ? { is_error: true, result: message.error.message }
              : stop === 'end_turn' || stop === 'max_tokens' || cancelled
                ? { is_error: false }
                : { is_error: true, result: `Antigravity stopped: ${stop ?? 'unknown'}` }
            flush()
            notify(id, false)
            terminateChild(child)
          }
        }
      }
    } catch (error) {
      failed = true
      result ??= { is_error: true, result: error?.message }
      running.terminate?.()
    } finally {
      clearTimeout(acpTimer)
      code = await done
      running.permissions?.resolveAll('decline')
    }

    const succeeded = !failed && (result ? !result.is_error : code === 0)
    const status = running.stopping || cancelled ? 'interrupted' : succeeded ? 'completed' : 'failed'
    const error = status === 'failed'
      ? (typeof result?.result === 'string' && result.result.slice(0, 500)) ||
        stderrTail.trim().slice(0, 500) ||
        'Antigravity failed to respond. Check the Mac agy CLI login and workspace.'
      : null
    if (running.thought.trim()) {
      turn.items.push({
        type: 'reasoning',
        id: 'antigravity-item:' + randomUUID(),
        summary: [],
        content: [running.thought.trimEnd()],
        at: timestamp(),
      })
      running.thought = ''
    }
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
          startedAt: job.at,
          session: remoteConversationId ?? sessionId(id),
          model: row.model,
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
        held: status !== 'completed' && !running.promoteQueued,
        ...(remoteConversationId ? { conversationId: remoteConversationId } : {}),
        turns: nextTurns,
        last: { ...job, status, endedAt: timestamp(), error },
      })
    } finally {
      active.delete(id)
      revision++
      notify(id, true)
    }
    if (status === 'completed' || running.promoteQueued) kick(id)
  }

  function kick(id) {
    void start(id).catch(error => console.error('Antigravity bridge:', error.code ?? error.name))
  }

  function startNow(id, row, next, accepted) {
    if (active.has(id) || row.data?.held || row.data?.last?.status === 'running') return false
    void start(id, { row, next, accepted }).catch(error => console.error('Antigravity bridge:', error.code ?? error.name))
    return active.has(id)
  }

  async function prompt(id, requestId, text, images = []) {
    return queuePrompt({ lookup, session: key => session(key, true), update, kick, startNow }, id, requestId, text, images)
  }

  const followers = new Map()
  const watchRefs = new Map()

  function startWatching(id) {
    if (followers.has(id)) return
    let version = ''
    let checking = false
    let dirty = false
    let debounce = null
    let watchedDir = null
    let dirWatcher = null
    let stopped = false
    const entry = {
      timer: null,
      stop() {
        stopped = true
        clearInterval(entry.timer)
        clearTimeout(debounce)
        debounce = null
        try { dirWatcher?.close() } catch {}
        dirWatcher = null
        followers.delete(id)
      },
    }
    const triggerCheck = () => {
      if (stopped || closed || debounce) return
      debounce = setTimeout(() => {
        debounce = null
        void check()
      }, 120)
      debounce.unref?.()
    }
    const ensureWatcher = (convDir) => {
      if (stopped || closed || !convDir || convDir === watchedDir) return
      try { dirWatcher?.close() } catch {}
      watchedDir = convDir
      try {
        dirWatcher = watchFs(convDir, { persistent: false }, (_event, filename) => {
          const cid = session(id)?.conversationId
          if (!filename || !cid || String(filename).startsWith(cid)) triggerCheck()
        })
        dirWatcher.on('error', () => {
          try { dirWatcher?.close() } catch {}
          dirWatcher = null
          watchedDir = null
        })
      } catch {
        dirWatcher = null
        watchedDir = null
      }
    }
    const check = async () => {
      if (stopped || closed || active.has(id)) return
      if (checking) {
        dirty = true
        return
      }
      checking = true
      try {
        await index().catch(() => {})
        if (stopped || closed) return
        const row = session(id)
        if (!row?.conversationId) return
        const convDir = join(dirname(home), row.appDataDir || 'antigravity', 'conversations')
        ensureWatcher(convDir)
        const cid = row.conversationId
        const [dbInfo, walInfo, pbInfo] = await Promise.all([
          stat(join(convDir, `${cid}.db`)).catch(() => null),
          stat(join(convDir, `${cid}.db-wal`)).catch(() => null),
          stat(join(convDir, `${cid}.pb`)).catch(() => null),
        ])
        const next = `${dbInfo?.mtimeMs ?? 0}:${dbInfo?.size ?? 0}:${walInfo?.mtimeMs ?? 0}:${walInfo?.size ?? 0}:${pbInfo?.mtimeMs ?? 0}:${pbInfo?.size ?? 0}`
        if (version && next !== version) {
          await index(true).catch(() => {})
          revision++
          notify(id, true)
        }
        version = next
      } finally {
        checking = false
        if (dirty && !stopped && !closed) {
          dirty = false
          triggerCheck()
        }
      }
    }
    followers.set(id, entry)
    void check()
    entry.timer = setInterval(() => { void check() }, 2500)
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

  function close() {
    closed = true
    hub.close()
    for (const entry of dbWatchers.values()) entry.close()
    for (const entry of [...followers.values()]) entry.stop()
    for (const timer of replayRetryTimers.values()) clearTimeout(timer)
    replayRetryTimers.clear()
    for (const entry of acpHistories.values()) entry.controller?.abort()
    acpHistories.clear()
    hubTasks.clear()
    for (const running of active.values()) running.terminate?.()
  }

  return {
    catalog,
    close,
    revision: () => revision,
    onCatalogChange,
    onProviderChange(listener) {
      providerListeners.add(listener)
      return () => providerListeners.delete(listener)
    },
    async workspaceForThread(id) { return (await lookup(id)).cwd },
    follow: followThread,
    async providerInfo(refresh = false) {
      if (refresh) await refreshModels(true)
      else refreshModels(false)
      return buildProviderInfo()
    },
    async usageReport() {
      const { stdout } = await execFileAsync(binary, ['usage', '--json'], {
        cwd: homedir(), env: process.env, timeout: 15_000, maxBuffer: 2 * 1024 * 1024,
      })
      return JSON.parse(stdout)
    },
    async create(cwd, requestId, selection = {}) {
      return createBridgeThread({
        cwd, requestId, selection, prefix, label: 'Antigravity', session, save: store.save,
        defaultSlug: fallbackModel.slug, extra: { turns: [], modelSelectedAt: timestamp() },
      })
    },
    prompt,
    async detail(id, { bounded, cursor, allowStale } = {}) {
      let current = await lookup(id)
      let turns = Array.isArray(current.data?.turns) ? current.data.turns : []
      let loadedFromHub = false
      if (current.conversationId && current.appDataDir === 'antigravity') {
        const connectedHub = await hub.ensureConnected().catch(() => null)
        if (connectedHub) {
          try {
            const { steps } = await hub.getTrajectorySteps(current.conversationId)
            const hubTurns = buildTurnsFromHubSteps(id, steps, current.updatedAt)
            if (hubTurns.length > 0) {
              turns = hubTurns
              loadedFromHub = true
            }
            if (!active.has(id)) {
              rememberHubTasks(id, current.conversationId, current.meta, steps)
            }
            current = session(id, true) ?? current
          } catch {}
        }
      }
      if (!loadedFromHub && current.conversationId && launch === spawn) {
        const convDir = join(dirname(home), current.appDataDir || 'antigravity', 'conversations')
        const [dbInfo, walInfo, pbInfo] = await Promise.all([
          stat(join(convDir, `${current.conversationId}.db`)).catch(() => null),
          stat(join(convDir, `${current.conversationId}.db-wal`)).catch(() => null),
          stat(join(convDir, `${current.conversationId}.pb`)).catch(() => null),
        ])
        const version = dbInfo?.isFile()
          ? `db-v2:${dbInfo.ino}:${dbInfo.mtimeMs}:${dbInfo.size}:${walInfo?.mtimeMs ?? 0}:${walInfo?.size ?? 0}`
          : pbInfo?.isFile()
            ? `pb:${pbInfo.ino}:${pbInfo.mtimeMs}:${pbInfo.size}`
            : `ts:${current.updatedAt}`
        const previous = acpHistories.get(current.conversationId)
        let cached = previous
        const throttleReplay = allowStale && !cursor && cached && cached.version !== version &&
          (Date.now() - (cached.startedAt ?? 0) < 1_500) &&
          (Array.isArray(cached.turns) || Array.isArray(cached.stale))
        if (throttleReplay) {
          const convId = current.conversationId
          if (!replayRetryTimers.has(convId)) {
            const remaining = Math.max(50, 1_500 - (Date.now() - (cached.startedAt ?? 0)))
            const timer = setTimeout(() => {
              replayRetryTimers.delete(convId)
              if (!closed) notify(id, false)
            }, remaining)
            timer.unref?.()
            replayRetryTimers.set(convId, timer)
          }
        }
        if (cached?.version !== version && !throttleReplay) {
          if (cached?.turns === null) cached.controller?.abort()
          const controller = new AbortController()
          const convId = current.conversationId
          const pendingRetry = replayRetryTimers.get(convId)
          if (pendingRetry) {
            clearTimeout(pendingRetry)
            replayRetryTimers.delete(convId)
          }
          const next = {
            version,
            startedAt: Date.now(),
            controller,
            turns: null,
            read: null,
          }
          next.read = (async () => {
              const diskCache = await readHistoryCache(convId, version)
              if (diskCache) {
                if (diskCache.modelSelection) setSessionModel(convId, id, diskCache.modelSelection)
                return diskCache.turns
              }
              const timeline = dbInfo?.isFile()
                ? readStepTimeline(join(convDir, `${convId}.db`))
                : null
              let detectedModel = null
              const loaded = await loadAcpHistory(
                binary,
                launch,
                id,
                convId,
                current.cwd,
                current.appDataDir,
                current.updatedAt,
                timeline,
                controller.signal,
                (modelInfo) => {
                  detectedModel = modelInfo
                  setSessionModel(convId, id, modelInfo)
                },
                convDir,
              ).catch(() => null)
              if (Array.isArray(loaded) && loaded.length > 0 && !controller.signal.aborted) {
                void writeHistoryCache(convId, version, loaded, detectedModel)
              }
              return loaded
          })().then((loaded) => {
            if (!Array.isArray(loaded) || controller.signal.aborted) {
              if (acpHistories.get(convId) === next) acpHistories.delete(convId)
              next.turns = null
              return null
            }
            next.turns = loaded
            return loaded
          })
          acpHistories.delete(current.conversationId)
          acpHistories.set(current.conversationId, next)
          if (acpHistories.size > 16) {
            const [evictedId, evicted] = acpHistories.entries().next().value
            evicted.controller?.abort()
            acpHistories.delete(evictedId)
          }
          cached = next
        }
        let stale = null
        if (allowStale && !cursor && !cached.turns) {
          // Keep using whatever history is available while this version is still replaying,
          // including the case where the previous load already returned and was then replaced.
          if (cached.stale === undefined) {
            cached.stale = previous?.turns ?? previous?.stale ??
              (await readHistoryCacheAny(current.conversationId))?.turns ?? null
          }
          stale = cached.stale
        }
        if (allowStale && !cursor && !cached.turns &&
            (stale?.length || turns.length || current.preview)) {
          // A cold replay can take ten seconds. Paint the local preview and
          // refresh once on success, without a notification loop on failure.
          if (stale?.length) turns = stale
          if (!cached.refreshScheduled) {
            cached.refreshScheduled = true
            void cached.read.then(loaded => {
              if (!closed && loaded?.length && acpHistories.get(current.conversationId) === cached)
                notify(id, false)
            }).catch(() => {})
          }
        } else {
          const loaded = await cached.read
          if (Array.isArray(loaded) && loaded.length > 0) {
            turns = loaded
          }
        }
        current = session(id, true) ?? current
      }
      // Replay arrays are shared across reads. Never append live items or mark
      // a turn in progress on the cached array itself.
      turns = turns.slice()
      const running = current.running
      const job = running?.job ?? current.data?.last
      if (!turns.length && current.preview && !job) {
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
      const localTurns = current.data?.turns ?? []
      const matchedTurns = new Set()
      const localOnly = []
      function matchPhoneTurn(local, texts) {
        const exact = turns.findIndex(turn => turn.id === local.id)
        if (exact >= 0) return exact
        const end = local.completedAt ?? Infinity
        let match = -1
        let distance = Infinity
        for (const [index, turn] of turns.entries()) {
          if (matchedTurns.has(index) || !(turn.id.includes(':acp:') || turn.id.includes(':ls:')) ||
              turn.startedAt < Math.floor(local.startedAt) - 5 || turn.startedAt > end + 5) continue
          const prompt = turn.items?.find(item => item.type === 'userMessage')
          if (!prompt?.content?.some(part => part.type === 'text' && texts.some(text =>
            part.text === text || part.text?.startsWith(text ? text + '\n\nAttached image: ' : 'Attached image: ')))) continue
          const gap = Math.abs(turn.startedAt - local.startedAt)
          if (gap < distance) { match = index; distance = gap }
        }
        return match
      }
      let latestPhoneId
      if (job) {
        const fallback = turnFor(id, job.id, job.text ?? '', job.at ?? timestamp())
        latestPhoneId = fallback.id
        const local = running?.turn ?? localTurns.find(turn => turn.id === latestPhoneId)
        const completedAt = job.endedAt ? seconds(job.endedAt) : null
        const match = matchPhoneTurn({ ...fallback, completedAt }, [job.text ?? '', promptWithImages(job)])
        let replacement = local ?? {
          ...fallback,
          status: job.status === 'running' ? 'interrupted' : job.status,
          completedAt: completedAt ?? fallback.completedAt,
        }
        if (running) {
          const items = [...running.turn.items]
          if (running.thought) items.push({ type: 'reasoning', id: fallback.id + ':thought', summary: [], content: [running.thought], at: timestamp() })
          if (running.partial) items.push({ type: 'agentMessage', id: fallback.id + ':stream', text: running.partial, streaming: true })
          replacement = { ...running.turn, items }
        }
        if (match >= 0) {
          matchedTurns.add(match)
          if (local) {
            const replayed = turns[match]
            // The Hub can update a background step and the reply in place.
            // Keep local failures and never replace a full phone answer with
            // an incomplete or text-only replay.
            const replayedAdvanced = !running && loadedFromHub && local.status === 'completed' &&
              replayed.items.length >= local.items.length &&
              (!local.items.some(item => item.type === 'agentMessage') ||
                replayed.items.some(item => item.type === 'agentMessage' && item.text?.trim()))
            if (replayedAdvanced) {
              const items = replayed.items.slice()
              if (local.items?.[0]?.type === 'userMessage' && items[0]?.type === 'userMessage') {
                items[0] = local.items[0]
              }
              turns[match] = { ...replayed, id: replacement.id, startedAt: replacement.startedAt, items }
            } else {
              turns[match] = replacement
            }
          }
        } else {
          localOnly.push(replacement)
        }
      }
      // Replay only knows about prompts that reached Antigravity. Keep older
      // phone-only turns and use a distinct replay match for each saved turn.
      for (const local of localTurns) {
        if (local.id === latestPhoneId) continue
        const user = local.items?.find(item => item.type === 'userMessage')
        const texts = (user?.content ?? []).filter(part => part.type === 'text').map(part => part.text)
        const match = matchPhoneTurn(local, texts)
        if (match >= 0) matchedTurns.add(match)
        else localOnly.push(local)
      }
      for (const local of localOnly) {
        const after = turns.findIndex(turn => turn.startedAt > local.startedAt)
        turns.splice(after < 0 ? turns.length : after, 0, local)
      }
      const desktop = ideRun(current)
      if (desktop && turns.length) {
        // Mobile groups work by run ID. The shell and the last replayed turn
        // must refer to the same run, even when only the summary changes.
        turns[turns.length - 1] = {
          ...turns.at(-1), id: desktop.id,
          ...(current.ideRunning ? { status: 'inProgress', completedAt: null } : {}),
        }
      }
      // The running-task list drops finished children. Keep their links from the IDE's
      // parent relationship, without treating arbitrary IDs in tool output as navigable.
      if (current.conversationId && turns.length) {
        const parent = prefix + current.conversationId
        const children = [...dbSessions.values()].filter(child => child.parentThreadId === parent)
        const agents = turns.flatMap(turn => turn.items.filter(item => item.type === 'providerSubagent'))
        const linked = new Set(agents.map(item => item.childThreadId))
        for (const agent of agents) {
          if (agent.childThreadId) continue
          const exact = children.find(child => child.conversationId === agent.childConversationId)
          const matches = !agent.childConversationId && agent.title && agent.title !== 'Subagent' &&
            agents.filter(other => other.title === agent.title).length === 1
            ? children.filter(child => child.title === agent.title) : []
          const target = exact ?? (matches.length === 1 ? matches[0] : null)
          if (!target || linked.has(target.id)) continue
          const index = turns.findIndex(turn => turn.items.includes(agent))
          const turn = turns[index]
          const child = { ...agent, childThreadId: target.id }
          if (exact && agent.status !== 'failed') {
            child.status = target.ideRunning ? 'inProgress' : target.childStatus
            child.completedAtMs = target.ideRunning ? null : target.updatedAt * 1000
          }
          turns[index] = { ...turn, items: turn.items.map(item => item === agent ? child : item) }
          linked.add(target.id)
        }
        // Some IDE replays omit the invocation entirely. Keep the child accessible after it stops.
        for (const child of children) {
          if (child.ideRunning || linked.has(child.id)) continue
          const index = Math.max(0, turns.findLastIndex(turn => turn.startedAt <= child.createdAt))
          const turn = turns[index]
          turns[index] = { ...turn, items: [...turn.items, {
            type: 'providerSubagent', id: id + ':child:' + child.conversationId,
            tool: 'invoke_subagent', title: child.title, prompt: '', output: child.preview,
            status: child.childStatus, childThreadId: child.id, startedAtMs: child.createdAt * 1000,
            completedAtMs: child.updatedAt * 1000, at: new Date(child.updatedAt * 1000).toISOString(),
          }] }
        }
      }
      if (!running && (current.pendingBackgroundTasks?.length ?? 0) > 0 && turns.length > 0) {
        const lastTurn = turns.at(-1)
        const items = [...(lastTurn.items ?? [])]
        for (const task of current.pendingBackgroundTasks) {
          if (task.kind !== 'subagent') continue
          if (task.childThreadId && turns.some(turn => turn.items.some(item =>
            item.type === 'providerSubagent' && item.childThreadId === task.childThreadId))) continue
          const existing = items.find(item =>
            item.type === 'providerSubagent' &&
            ((task.childThreadId && item.childThreadId === task.childThreadId) ||
              (!item.childThreadId && item.status === 'inProgress' && (!task.description || item.title === task.description))))
          if (existing) {
            if (task.childThreadId && !existing.childThreadId) {
              items[items.indexOf(existing)] = { ...existing, childThreadId: task.childThreadId }
            }
          } else {
            items.push({
              type: 'providerSubagent',
              id: `${id}:child:${task.taskId}`,
              tool: 'invoke_subagent',
              title: task.description ?? 'Subagent',
              prompt: '',
              output: '',
              status: 'inProgress',
              childThreadId: task.childThreadId ?? null,
              at: timestamp(),
              startedAtMs: Date.now(),
            })
          }
        }
        turns[turns.length - 1] = { ...lastTurn, items }
      }
      if (!running && current.conversationId) {
        const ask = current.meta?.ask
        const lastTurn = turns.at(-1)
        if (ask && lastTurn) {
          const askId = `${id}:ask:${ask.callId}`
          const items = lastTurn.items ?? []
          if (!items.some(item => item.id === askId)) {
            const question = pendingAskText(ask.questions)
            turns[turns.length - 1] = {
              ...lastTurn,
              items: [...items, {
                type: 'agentMessage',
                id: askId,
                text: `${question}\n\nAntigravity is waiting for your answer on this Mac.`,
                streaming: false,
                at: new Date().toISOString(),
              }],
            }
          }
        }
      }
      return paginateDetail({ id, row: current, turns, running, job, modelSlug: defaultModel.slug,
        bounded, cursor, label: 'Antigravity', applySummary: thread => applySummary(thread, current, desktop), boundedTurns: 4 })
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      const row = await lookup(id)
      if (dispatchBridgeCommand(command, {
        id, row, update, kick, label: 'Antigravity',
        touch: () => { revision++; notify(id, true) },
      })) return
      const modelChange = () => {
        const { chosen, effort } = selectBridgeModel({
          models, selection: command.modelSelection, driver, label: 'Antigravity',
        })
        return { model: chosen.slug, effort: effort ?? null, modelSelectedAt: timestamp() }
      }
      switch (command.type) {
        case 'thread.runtime-mode.set': {
          if (!runtimeModes.includes(command.runtimeMode))
            throw Error('That Antigravity runtime mode is unavailable')
          // A running turn keeps the mode it started with; the change lands on the next turn.
          return update(id, row, { runtimeMode: command.runtimeMode })
        }
        case 'thread.model-selection.set':
          return update(id, row, modelChange())
        case 'message.dispatch': {
          if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
              command.deliveryIntent === 'restart' || typeof command.text !== 'string' ||
              (!command.text.trim() && !attachments?.files.length && !attachments?.images.length) ||
              typeof command.messageId !== 'string' || !uuid.test(command.messageId))
            throw Error('This Antigravity connection cannot send this message')
          if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active')
            throw Error('Queue a follow-up to send it after the Antigravity turn')
          if (command.runtimeMode !== undefined && !runtimeModes.includes(command.runtimeMode))
            throw Error('That Antigravity runtime mode is unavailable')
          if (row.data?.accepted?.includes(command.messageId)) return
          const changes = command.modelSelection ? modelChange() : {}
          if (command.runtimeMode !== undefined)
            changes.runtimeMode = command.runtimeMode
          if (Object.keys(changes).length) update(id, row, changes)
          return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
        }
      }
      throw Error('This operation is unavailable for Antigravity chats')
    },
  }
}
