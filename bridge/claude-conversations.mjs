import { claudeGoCredential, claudeUsageReport } from './usage-accounts.mjs'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createReadStream, constants, watch as watchFs } from 'node:fs'
import { access, open, readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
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
function runtimeFromPermission(mode) {
  if (mode === 'bypassPermissions') return 'full-access'
  if (mode === 'acceptEdits') return 'auto-accept-edits'
  if (mode === 'auto') return 'auto'
  return 'approval-required'
}
const permissionMode = {
  'approval-required': 'manual',
  'auto-accept-edits': 'acceptEdits',
  auto: 'auto',
  'full-access': 'bypassPermissions',
}
const model = { slug: 'default', name: 'Claude Code', isCustom: false, isDefault: true, capabilities: null }
const fallbackModels = [model, ...['sonnet', 'opus', 'haiku'].map(slug => ({
  slug, name: slug[0].toUpperCase() + slug.slice(1), isCustom: false, isDefault: false,
  capabilities: slug === 'haiku' ? null : { optionDescriptors: [{
    id: 'reasoningEffort', label: 'Reasoning', role: 'reasoning', type: 'select',
    options: ['low', 'medium', 'high'].map(id => ({ id, label: id })),
  }] },
}))]

const effortLevels = new Set(['low', 'medium', 'high', 'xhigh', 'max'])

async function discoverClaudeModels(binary, home) {
  return new Promise(resolve => {
    const child = execFile(binary, [
      '-p', '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--permission-mode', 'manual',
      '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    ], { cwd: homedir(), env: { ...process.env, CLAUDE_CONFIG_DIR: home }, timeout: 5000 },
    (error, stdout) => {
      if (error) return resolve(null)
      const response = stdout.split('\n').map(parse).find(event =>
        event?.type === 'control_response' && event.response?.request_id === 'models')
      const entries = response?.response?.response?.models
      if (!Array.isArray(entries)) return resolve(null)
      const catalog = entries.flatMap(entry => {
        const slug = entry?.value
        if (typeof slug !== 'string' || !slug.trim() || slug.startsWith('-')) return []
        const levels = Array.isArray(entry.supportedEffortLevels)
          ? entry.supportedEffortLevels.filter(id => effortLevels.has(id)) : []
        const label = typeof entry.displayName === 'string' ? entry.displayName.trim() : ''
        const name = label && !label.toLowerCase().includes(slug.toLowerCase()) ? slug + ' · ' + label : label || slug
        return [{ slug, name, isCustom: false, isDefault: slug === 'default',
          capabilities: levels.length ? { optionDescriptors: [{
            id: 'reasoningEffort', label: 'Reasoning', role: 'reasoning', type: 'select',
            options: levels.map(id => ({ id, label: id })),
          }] } : null }]
      })
      if (!catalog.some(entry => entry.isDefault)) catalog.unshift(model)
      resolve(catalog.length > 1 ? catalog : null)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }) + '\n')
  })
}

function transcriptModel(requested, actual) {
  const value = String(requested || actual || '').toLowerCase()
  if (value.includes('fable')) return 'fable'
  if (value.includes('opus')) return 'opus'
  if (value.includes('haiku')) return 'haiku'
  if (value.includes('sonnet')) return 'sonnet'
  return null
}

function transcriptEffort(row) {
  const value = row?.effort ?? row?.perTurnEffort ?? row?.message?.effort
  return effortLevels.has(value) ? value : null
}

// The desktop app resuming a session replays the previous transcript tail inside the
// first prompt, ending it with this marker; only what follows is the user's new prompt.
const CONTINUATION_MARKER = 'Continue where you left off.'

function userText(row) {
  if (row?.type !== 'user' || row.isSidechain || row.isCompactSummary || row.isVisibleInTranscriptOnly)
    return ''
  if (row.origin?.kind === 'peer' && typeof row.origin.body === 'string') return row.origin.body.trim()
  let text = textOf(blocks(row.message)).trim()
  if (/^<(?:local-command-caveat|command-name|local-command-stdout|local-command-stderr|system-reminder|task-notification)>/.test(text))
    return ''
  const continuation = text.lastIndexOf(CONTINUATION_MARKER)
  if (continuation !== -1) text = text.slice(continuation + CONTINUATION_MARKER.length).trim()
  if (!text) return ''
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

const turnItemIds = new WeakMap()
const readOnlyTools = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch'])
const largeInputFields = new Set(['content', 'old_string', 'new_string', 'new_source'])

function truncateText(text, limit) {
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function compactToolInput(name, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const isEditTool = name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit'
  let changed = false
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof value === 'string') {
      const limit = isEditTool && largeInputFields.has(key) ? 400 : 1000
      if (value.length > limit) {
        out[key] = truncateText(value, limit)
        changed = true
        continue
      }
    }
    out[key] = value
  }
  return changed ? out : input
}

function compactToolOutput(toolName, output, isError) {
  if (!output) return ''
  if (isError) return output.length > 2000 ? '…' + output.slice(-2000) : output
  const limit = readOnlyTools.has(toolName) ? 400
    : toolName === 'Agent' || toolName === 'Task' ? 8000 : 1600
  return truncateText(output, limit)
}

// Claude writes task notifications as their own user row, wrapped in a system reminder, or
// as a queue-operation whose content is the notification; the wrapped and queued rows carry
// no message timestamp, so callers detect them before the timestamp check.
function taskNotification(row) {
  if (row.subtype === 'task_notification') {
    return { toolId: row.tool_use_id, status: row.status, summary: row.summary }
  }
  const text = row.type === 'user'
    ? textOf(blocks(row.message)).trim()
    : row.type === 'queue-operation' && typeof row.content === 'string'
      ? row.content.trim()
      : ''
  if (text.length === 0) return null
  if (!text.startsWith('<task-notification>') &&
      !(text.startsWith('<system-reminder>') && text.includes('<task-notification>'))) return null
  return {
    toolId: row.tool_use_id ?? /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(text)?.[1],
    status: row.status ?? /<status>([^<]+)<\/status>/.exec(text)?.[1],
    summary: row.summary ?? /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1],
  }
}

function isAsyncSubagentLaunch(row, output, runInBackground = false) {
  const result = row?.toolUseResult ?? row?.tool_use_result
  if (result && typeof result === 'object') {
    if (result.status === 'async_launched' || result.isAsync === true) return true
  }
  if (runInBackground) return true
  return typeof output === 'string' &&
    /\b(?:async_launched|Async agent launched|background agent)\b/i.test(output)
}

function applyTaskNotification(row, calls) {
  const notification = taskNotification(row)
  if (!notification) return false
  const item = calls.get(notification.toolId)
  const status = notification.status
  if (item && ['completed', 'failed', 'stopped'].includes(status)) {
    const at = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp))
      ? row.timestamp : timestamp()
    const summary = (notification.summary ?? '').slice(0, 16000)
    if (item.type === 'providerSubagent') {
      item.status = status === 'stopped' ? 'interrupted' : status
      item.output = summary
      item.at = at
      item.completedAtMs = Date.parse(at)
    } else if (item.type === 'commandExecution' && item.status === 'inProgress') {
      item.status = status === 'stopped' ? 'interrupted' : status
      item.at = at
      item.completedAtMs = Date.parse(at)
      if (summary) item.aggregatedOutput = [item.aggregatedOutput, summary].filter(Boolean).join('\n')
    }
  }
  return true
}

function appendRow(turn, row, calls) {
  if (!row || row.isSidechain) return
  if (applyTaskNotification(row, calls)) return
  const at = typeof row.timestamp === 'string' && Number.isFinite(Date.parse(row.timestamp)) ? row.timestamp : timestamp()
  if (typeof row.uuid !== 'string' || !['user', 'assistant'].includes(row.type)) return
  const key = 'claude-item:' + row.uuid
  let seenIds = turnItemIds.get(turn)
  if (!seenIds) {
    seenIds = new Set(turn.items.map(item => item.id))
    turnItemIds.set(turn, seenIds)
  }
  for (const [index, block] of blocks(row.message).entries()) {
    const id = key + ':' + index
    if (row.type === 'assistant' && block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking) {
      if (!seenIds.has(id)) {
        seenIds.add(id)
        turn.items.push({ type: 'reasoning', id, summary: [], content: [block.thinking], at })
      }
    }
    if (row.type === 'assistant' && block.type === 'text' && block.text) {
      if (!seenIds.has(id)) {
        seenIds.add(id)
        turn.items.push({ type: 'agentMessage', id, text: block.text, streaming: false, at })
      }
    }
    if (row.type === 'assistant' && block.type === 'tool_use' && !calls.has(block.id)) {
      const subagent = block.name === 'Agent' ||
        (block.name === 'Task' && typeof block.input?.prompt === 'string')
      const type = subagent ? 'providerSubagent'
        : block.name === 'Bash' && typeof block.input?.command === 'string' ? 'commandExecution' : 'claudeTool'
      const item = {
        type, id, tool: block.name, toolUseId: block.id,
        arguments: compactToolInput(block.name, block.input), command: block.input?.command,
        ...(type === 'commandExecution' ? { aggregatedOutput: '' } : { output: '' }),
        status: 'inProgress', at,
        ...(subagent ? {
          title: block.input?.description ?? block.input?.subagent_type,
          prompt: block.input?.prompt, model: block.input?.model, startedAtMs: Date.parse(at),
          ...(block.input?.run_in_background === true ? { runInBackground: true } : {}),
        } : {}),
      }
      calls.set(block.id, item)
      turn.items.push(item)
    }
    if (row.type === 'user' && block.type === 'tool_result') {
      const item = calls.get(block.tool_use_id)
      if (item) {
        const output = typeof block.content === 'string' ? block.content : textOf(block.content ?? [])
        const compacted = compactToolOutput(item.tool, output, block.is_error)
        if (item.type === 'commandExecution') item.aggregatedOutput = compacted
        else item.output = compacted
        item.status = block.is_error ? 'failed' : 'completed'
        if (item.type === 'providerSubagent') {
          const result = row.toolUseResult ?? row.tool_use_result
          if (typeof result?.agentId === 'string') item.agentId = result.agentId
          if (typeof result?.resolvedModel === 'string') item.model = result.resolvedModel
          if (!block.is_error && isAsyncSubagentLaunch(row, output, item.runInBackground)) {
            item.status = 'inProgress'
          }
          item.at = at
          if (item.status !== 'inProgress') item.completedAtMs = Date.parse(at)
        } else if (item.type === 'commandExecution' && !block.is_error &&
            typeof row.toolUseResult?.backgroundTaskId === 'string') {
          // The launch result is not completion: the shell keeps running until a task notification.
          item.status = 'inProgress'
          item.backgroundTaskId = row.toolUseResult.backgroundTaskId
          if (typeof row.toolUseResult.backgroundOutputPath === 'string')
            item.backgroundOutputPath = row.toolUseResult.backgroundOutputPath
        }
      }
    }
  }
}

function applyQueueOperation(queue, row) {
  if (row?.type !== 'queue-operation') return
  const op = row.operation
  if (op === 'enqueue' && typeof row.content === 'string') {
    const peer = /^<cross-session-message[^>]*>\n?([\s\S]*?)\n?<\/cross-session-message>$/.exec(row.content.trim())
    const text = (peer ? peer[1] : row.content).trim()
    if (!text) return
    const id = `desktop-queue:${row.timestamp}:${queue.length}`
    queue.push({
      id,
      clientUserMessageId: id,
      text,
      requestedAt: row.timestamp,
      editable: false,
      canSteer: false,
    })
  } else if (op === 'dequeue') {
    queue.shift()
  } else if (op === 'remove') {
    if (typeof row.content === 'string') {
      const target = row.content.trim()
      const index = queue.findIndex(item => item.text === target)
      if (index >= 0) queue.splice(index, 1)
    } else {
      queue.shift()
    }
  } else if (op === 'clear' || op === 'popAll') {
    queue.length = 0
  }
}

// Claude keeps each Agent transcript beside its parent log, outside the catalog.
const childRef = id => /^(claude:[a-f0-9-]+):agent:([a-z0-9_-]{1,128})$/i.exec(id)
function agentDirectory(parent) {
  return join(dirname(parent.path), sessionId(parent.id), 'subagents')
}
async function linkAgentLogs(parent, turns, toolIds) {
  if (!parent.path) return
  if (!turns.some(turn => turn.items.some(item => item.type === 'providerSubagent'))) return
  const directory = agentDirectory(parent)
  const files = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const names = new Set(files.filter(file => file.isFile()).map(file => file.name))
  const byCall = new Map()
  for (const name of names) {
    const match = /^agent-([a-z0-9_-]{1,128})\.meta\.json$/i.exec(name)
    if (!match || !names.has('agent-' + match[1] + '.jsonl')) continue
    // The Agent call ID is immutable even as the provider updates completion metadata.
    const path = join(directory, name)
    let call = toolIds.get(path)
    if (!call) {
      call = parse(await readFile(path, 'utf8').catch(() => ''))?.toolUseId
      if (!call) continue
      toolIds.set(path, call)
      if (toolIds.size > 1024) toolIds.delete(toolIds.keys().next().value)
    }
    byCall.set(call, match[1])
  }
  for (const [index, turn] of turns.entries()) {
    let changed = false
    const items = turn.items.map(item => {
      if (item.type !== 'providerSubagent') return item
      const agent = byCall.get(item.toolUseId) ?? item.agentId
      if (!agent || !/^[a-z0-9_-]{1,128}$/i.test(agent) || !names.has('agent-' + agent + '.jsonl')) return item
      changed = true
      return { ...item, childThreadId: parent.id + ':agent:' + agent }
    })
    if (changed) turns[index] = { ...turn, items }
  }
}

async function readTurnsIncremental(path, id, info, previous = null) {
  const child = childRef(id)
  const expectedSession = sessionId(child?.[1] ?? id)
  if (!path) return { ino: 0, offset: 0, turns: [], calls: new Map(), desktopQueue: [] }
  const reuse = previous && previous.ino === info.ino && info.size >= previous.offset
  let offset = reuse ? previous.offset : 0
  const turns = reuse ? previous.turns : []
  const calls = reuse ? previous.calls : new Map()
  const desktopQueue = reuse ? (previous.desktopQueue ?? []) : []
  if (reuse && info.size === offset) return { ino: info.ino, offset, turns, calls, desktopQueue }
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const buffer = Buffer.allocUnsafe(65536)
    let leftover = Buffer.alloc(0)
    let position = offset
    const processLine = (line) => {
      const row = parse(line)
      if (!row || row.sessionId !== expectedSession) return
      if (child) {
        if (!row.isSidechain || row.agentId !== child[2]) return
        row.isSidechain = false
      } else if (row.isSidechain) return
      if (applyTaskNotification(row, calls)) return
      if (!Number.isFinite(Date.parse(row.timestamp))) return
      if (row.type === 'queue-operation') {
        applyQueueOperation(desktopQueue, row)
        return
      }
      const text = userText(row)
      const itemId = userItemId(row)
      if (text && itemId) turns.push(turnFor(id, itemId, text, row.timestamp))
      const turn = turns.at(-1)
      if (!turn) return
      appendRow(turn, row, calls)
      if (row.type === 'assistant' && !row.isSidechain) {
        turn.completedAt = seconds(row.timestamp)
        if (row.isApiErrorMessage) turn.status = 'failed'
      }
    }
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (bytesRead === 0) break
      position += bytesRead
      const chunk = leftover.length ? Buffer.concat([leftover, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead)
      let start = 0
      let nl
      while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
        const slice = chunk.subarray(start, nl)
        offset += slice.length + 1
        start = nl + 1
        processLine(slice.toString('utf8').replace(/\r$/, ''))
      }
      leftover = start < chunk.length ? Buffer.from(chunk.subarray(start)) : Buffer.alloc(0)
    }
    if (leftover.length && parse(leftover.toString('utf8'))) {
      offset += leftover.length
      processLine(leftover.toString('utf8'))
    }
  } finally {
    await handle.close()
  }
  return { ino: info.ino, offset, turns, calls, desktopQueue }
}

async function readSession(path, id, info, previous = null) {
  const reuse = Boolean(previous && previous.ino === info.ino && info.size >= previous.offset)
  let offset = reuse ? previous.offset : 0
  let first = reuse ? previous.first : undefined
  let recent = reuse ? previous.recent : undefined
  let title = reuse ? previous.title : undefined
  let result = reuse ? previous.result : undefined
  let resultText = reuse ? previous.resultText : undefined
  let detectedModel = reuse ? previous.detectedModel : undefined
  let detectedEffort = reuse ? previous.detectedEffort : undefined
  let permissionMode = reuse ? previous.permissionMode : undefined
  const desktopQueue = reuse ? [...previous.desktopQueue] : []
  const activeSubagents = reuse ? new Map(previous.activeSubagents) : new Map()
  const backgroundSubagents = reuse ? new Set(previous.backgroundSubagents) : new Set()
  const backgroundTasks = reuse ? new Map([...previous.backgroundTasks].map(([k, v]) => [k, { ...v }])) : new Map()
  const processLine = (line) => {
    const row = parse(line)
    if (row?.sessionId !== id || row.isSidechain) return
    const notification = taskNotification(row)
    if (notification) {
      if (notification.toolId && ['completed', 'failed', 'stopped'].includes(notification.status)) {
        activeSubagents.delete(notification.toolId)
        backgroundTasks.delete(notification.toolId)
      }
      return
    }
    if (row.type === 'custom-title' && row.customTitle) title = row.customTitle
    if (!Number.isFinite(Date.parse(row.timestamp))) return
    if (row.type === 'queue-operation') {
      applyQueueOperation(desktopQueue, row)
      return
    }
    if (typeof row.permissionMode === 'string') permissionMode = row.permissionMode
    if (row.type === 'assistant') {
      const model = transcriptModel(row.requestedModel, row.message?.model)
      if (model) detectedModel = model
      const effort = transcriptEffort(row)
      if (effort) detectedEffort = effort
      for (const block of blocks(row.message)) {
        if (block.type === 'tool_use' && block.id &&
            (block.name === 'Agent' || (block.name === 'Task' && typeof block.input?.prompt === 'string'))) {
          const label = typeof block.input?.description === 'string' && block.input.description.trim()
            ? block.input.description.trim()
            : typeof block.input?.subagent_type === 'string' && block.input.subagent_type.trim()
              ? block.input.subagent_type.trim()
              : ''
          activeSubagents.set(block.id, {
            taskId: block.id, kind: 'subagent',
            ...(label ? { description: truncateText(label, 200) } : {}),
          })
          if (block.input?.run_in_background === true) backgroundSubagents.add(block.id)
        }
        if (block.type === 'tool_use' && block.id && block.name === 'Bash' &&
            block.input?.run_in_background === true) {
          const command = typeof block.input.command === 'string' ? block.input.command.trim() : ''
          backgroundTasks.set(block.id, {
            taskId: block.id, kind: 'command',
            ...(command.length === 0 ? {} : { description: truncateText(command, 200) }),
          })
        }
      }
    }
    if (row.type === 'user') {
      for (const block of blocks(row.message)) {
        if (block.type === 'tool_result' && activeSubagents.has(block.tool_use_id)) {
          const output = typeof block.content === 'string' ? block.content : textOf(block.content ?? [])
          if (block.is_error || !isAsyncSubagentLaunch(row, output, backgroundSubagents.has(block.tool_use_id))) {
            activeSubagents.delete(block.tool_use_id)
          }
        }
        const task = block.type === 'tool_result' ? backgroundTasks.get(block.tool_use_id) : undefined
        if (task) {
          if (block.is_error || typeof row.toolUseResult?.backgroundTaskId !== 'string') {
            backgroundTasks.delete(block.tool_use_id)
          } else if (typeof row.toolUseResult.backgroundOutputPath === 'string' &&
              isAbsolute(row.toolUseResult.backgroundOutputPath)) {
            task.outputPath = row.toolUseResult.backgroundOutputPath
          }
        }
      }
    }
    if (row.type === 'user' && userText(row) && userItemId(row)) {
      if (!first && typeof row.cwd === 'string' && isAbsolute(row.cwd)) {
        first = { cwd: row.cwd, timestamp: row.timestamp, gitBranch: row.gitBranch, title: userText(row).trim().replace(/\s+/g, ' ').slice(0, 120) }
      }
      recent = { timestamp: row.timestamp, id: userItemId(row) }
      result = null
    } else if (recent && row.type === 'assistant') {
      const reason = row.message?.stop_reason
      if (row.isApiErrorMessage || ['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(reason)) {
        result = { completedAt: row.timestamp, status: row.isApiErrorMessage ? 'failed' : 'completed' }
        resultText = textOf(blocks(row.message))
      }
    }
  }
  if (!reuse || info.size > offset) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const buffer = Buffer.allocUnsafe(65536)
      let leftover = Buffer.alloc(0)
      let position = offset
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) break
        position += bytesRead
        const chunk = leftover.length ? Buffer.concat([leftover, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead)
        let start = 0
        let nl
        while ((nl = chunk.indexOf(0x0a, start)) !== -1) {
          const slice = chunk.subarray(start, nl)
          offset += slice.length + 1
          start = nl + 1
          processLine(slice.toString('utf8').replace(/\r$/, ''))
        }
        leftover = start < chunk.length ? Buffer.from(chunk.subarray(start)) : Buffer.alloc(0)
      }
      if (leftover.length && parse(leftover.toString('utf8'))) {
        offset += leftover.length
        processLine(leftover.toString('utf8'))
      }
    } finally {
      await handle.close()
    }
  }
  const state = {
    ino: info.ino, offset, first, recent, title, result, resultText,
    detectedModel, detectedEffort, permissionMode, desktopQueue,
    activeSubagents, backgroundSubagents, backgroundTasks,
  }
  if (!first) return { row: null, state }
  return {
    state,
    row: {
      path, cwd: first.cwd, title: title || first.title,
      createdAt: seconds(first.timestamp), updatedAt: info.mtimeMs / 1000,
      latestUserMessageAt: recent.timestamp, latestUserMessageId: recent.id,
      branch: first.gitBranch, result, resultText, detectedModel, detectedEffort, permissionMode, seen: false,
      desktopQueueCount: desktopQueue.length,
      activeSubagentCount: activeSubagents.size,
      backgroundSubagents: [...activeSubagents.values()],
      backgroundTasks: [...backgroundTasks.values()],
    },
  }
}

// A stopped background task leaves no transcript marker, so the bridge records the ids it
// ended. The task wrote to its own output file, so lsof names exactly the process to stop.
function stopBackgroundProcess(outputPath) {
  if (typeof outputPath !== 'string' || !isAbsolute(outputPath)) return Promise.resolve(false)
  return new Promise((resolve) => {
    let output = ''
    let failed = false
    const child = spawn('lsof', ['-t', '--', outputPath], { stdio: ['ignore', 'pipe', 'ignore'] })
    const fail = () => {
      failed = true
      clearTimeout(timeout)
      resolve(false)
    }
    const timeout = setTimeout(() => {
      fail()
      terminateChild(child)
    }, 5_000)
    timeout.unref?.()
    child.stdout?.on('data', chunk => { if (!failed) output += chunk })
    child.once('error', fail)
    child.once('close', () => {
      clearTimeout(timeout)
      if (failed) return
      const pids = output.split('\n').map(Number)
        .filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
      for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch {} }
      if (pids.length) {
        const force = setTimeout(() => {
          for (const pid of pids) { try { process.kill(pid, 'SIGKILL') } catch {} }
        }, 5_000)
        force.unref?.()
      }
      resolve(true)
    })
  })
}

export async function loadClaudeConversations(state, {
  home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  configuredBinary = (process.env.MOBILELINK_CLAUDE_BIN ?? process.env.MOBILECODEX_CLAUDE_BIN),
  launch = spawn,
  stopProcess = stopBackgroundProcess,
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

  let models = fallbackModels
  let defaultPermissionMode = 'manual'
  let refreshing
  async function refreshModels() {
    if (refreshing) return refreshing
    refreshing = (async () => {
      const settings = await readFile(join(home, 'settings.json'), 'utf8').then(parse, () => null)
      defaultPermissionMode = settings?.permissions?.defaultMode ?? 'manual'
      if (launch === spawn && binary !== process.execPath)
        models = await discoverClaudeModels(binary, home) ?? models
    })().finally(() => { refreshing = undefined })
    return refreshing
  }
  await refreshModels()
  const directory = join(state, 'claude')
  let revision = 0
  const store = createSessionStore({
    directory, prefix, isId: id => uuid.test(id), onSave: () => { revision++ },
  })
  const overrides = store.overrides
  const { notify, follow, onCatalogChange } = createBridgeSubscriptions()
  const active = new Map()
  const followers = new Map()
  const watchRefs = new Map()
  const metadata = new Map()
  const histories = new Map()
  const agentToolIds = new Map()
  let sessions = new Map(), indexedAt = -Infinity, indexing

  function processAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try { process.kill(pid, 0); return true } catch (error) { return error.code === 'EPERM' }
  }

  async function readLiveSessionRecords() {
    if (process.platform === 'win32') return []
    const directory = join(home, 'sessions')
    const files = await readdir(directory).catch(() => [])
    const records = []
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      let record
      try { record = parse(await readFile(join(directory, name), 'utf8')) } catch { continue }
      if (!record || typeof record.sessionId !== 'string' || !processAlive(record.pid)) continue
      records.push(record)
    }
    return records
  }

  async function liveSessionRecord(id) {
    const target = sessionId(id)
    return (await readLiveSessionRecords()).find(record => record.sessionId === target) ?? null
  }

  async function deliverNext(id) {
    if (active.has(id)) return
    const row = session(id)
    if (!row) return
    const queue = row.data?.queue ?? []
    if (!queue.length || row.data.held || row.data.last?.status === 'running') return
    return start(id)
  }

  async function index(force = false) {
    if (!force && Date.now() - indexedAt < 1500) return sessions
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
              const parsed = await readSession(path, id, info, cached?.state ?? null)
              cached = { version, row: parsed.row, state: parsed.state }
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
    if (data?.last?.delegated && data.last.status === 'running')
      data = { ...data, last: { ...data.last, status: 'interrupted' } }
    if (!log && !data) return null
    const detectedModel = log?.detectedModel ?? null
    const desktopTurn = log && log.latestUserMessageId !== data?.last?.id && !active.has(id)
    const newerThan = at => desktopTurn && at && seconds(log.latestUserMessageAt) > seconds(at)
    const selected = newerThan(data?.modelSelectedAt ?? data?.updatedAt) ? undefined : data
    const chosenModel = selected?.model ?? detectedModel ?? model.slug
    const options = models.find(entry => entry.slug === chosenModel)?.capabilities?.optionDescriptors?.[0]?.options
    const effort = selected?.effort ?? (selected?.model ? undefined : log?.detectedEffort)
    const reasoningEffort = options?.some(option => option.id === effort) ? effort : undefined
    const override = newerThan(data?.runtimeModeSelectedAt ?? data?.updatedAt) ? undefined : data?.runtimeMode
    const inheritedPermission = log?.permissionMode ?? defaultPermissionMode
    const preserveNativeMode = !override && ['plan', 'dontAsk'].includes(inheritedPermission)
    const stoppedBackground = new Set(data?.stoppedBackgroundTasks ?? [])
    const pendingBackground = (log?.backgroundTasks ?? [])
      .filter(task => !stoppedBackground.has(task.taskId))
    return {
      id, cwd: log?.cwd ?? data.cwd, path: log?.path,
      name: data?.title ?? log?.title ?? 'Claude Code',
      providerInstanceId: driver, model: chosenModel, reasoningEffort,
      runtimeMode: override ?? runtimeFromPermission(inheritedPermission),
      nativePermissionMode: preserveNativeMode ? inheritedPermission : null,
      createdAt: log?.createdAt ?? seconds(data.createdAt),
      updatedAt: Math.max(log?.updatedAt ?? 0, data ? seconds(data.updatedAt) : 0),
      gitInfo: { branch: log?.branch },
      latestUserMessageAt: log?.latestUserMessageAt ?? data?.last?.at ?? null,
      latestUserMessageId: log?.latestUserMessageId,
      permissionMode: log?.permissionMode ?? null,
      desktopQueueCount: log?.desktopQueueCount ?? 0,
      desktopActiveSubagentCount: log?.activeSubagentCount ?? 0,
      pendingBackground,
      pendingBackgroundTasks: [
        ...pendingBackground.map(({ outputPath, ...task }) => task),
        ...(log?.backgroundSubagents ?? []),
      ],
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
  function applySummary(thread, row, liveBusy = false) {
    thread.runtimeMode = row.runtimeMode
    if (row.nativePermissionMode) thread.runtimeModeInherited = true
    thread.pendingBackgroundTasks = row.running || row.live ? (row.pendingBackgroundTasks ?? []) : []
    const activeSubagents = row.running?.activeSubagentCount ??
      ((row.live || liveBusy || followers.get(row.id)?.busy) ? (row.desktopActiveSubagentCount ?? 0) : 0)
    applyRunSummary(thread, row, { activeSubagents })
    if (row.desktopQueueCount) thread.queuedMessageCount += row.desktopQueueCount
    if (!row.running && (liveBusy || followers.get(row.id)?.busy) &&
        (!row.data?.last || row.latestUserMessageId !== row.data.last.id || row.data.last.status !== 'running')) {
      thread.latestRunId = row.latestUserMessageId ? row.id + ':run:' + row.latestUserMessageId : row.id + ':run:live'
      thread.activeRunId = thread.latestRunId
      thread.latestRunStartedAt = row.latestUserMessageAt ?? timestamp()
      thread.latestRunCompletedAt = null
      thread.status = 'running'
    }
  }
  async function catalog(archived = false) {
    ensureSessionsWatcher()
    const [, liveRecords] = await Promise.all([index(), readLiveSessionRecords()])
    const liveIds = new Set(liveRecords.map(record => prefix + record.sessionId))
    const liveBusyIds = new Set(
      liveRecords.filter(record => record.status && record.status !== 'idle').map(record => prefix + record.sessionId),
    )
    const threads = [], projects = new Map()
    for (const id of new Set([...sessions.keys(), ...overrides.keys()])) {
      const row = session(id)
      if (!row || Boolean(row.data?.archivedAt) !== archived) continue
      if (!row.path && !row.data?.last && !row.data?.queue.length) continue
      row.live = liveIds.has(id)
      const thread = threadShell(row)
      applySummary(thread, row, liveBusyIds.has(id))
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
    let row = direct?.row
    if (!row) {
      await lookup(id)
      row = session(id)
    }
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
    let result, done, code, failed = false, stderrTail = '', failureMessage = ''
    try {
      const content = job.images?.length ? [
        ...(job.text ? [{ type: 'text', text: job.text }] : []),
        ...await Promise.all(job.images.map(async ({ mimeType, path }) => ({
          type: 'image', source: { type: 'base64', media_type: mimeType, data: await readFile(path, 'base64') },
        }))),
      ] : job.text
      const env = { ...process.env }
      if (home !== join(homedir(), '.claude')) env.CLAUDE_CONFIG_DIR = home
      const runtimeMode = row.runtimeMode
      const modelArg = row.model !== model.slug ? row.model : null
      const effortArg = row.reasoningEffort
      const child = launch(binary, [
        '-p', '--permission-mode', row.nativePermissionMode ?? permissionMode[runtimeMode] ?? 'manual', '--permission-prompt-tool=stdio',
        '--input-format', 'stream-json', '--output-format', 'stream-json',
        '--verbose', '--include-partial-messages', row.path ? '--resume' : '--session-id', sessionId(id),
        ...(modelArg ? ['--model', modelArg] : []),
        ...(effortArg ? ['--effort', effortArg] : []),
      ], { cwd: row.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-4096) })
      running.child = child
      running.terminate = () => terminateChild(child)
      running.permissions = claudePermissionRequests(id, turn.id, child.stdin)
      child.stdin.on('error', () => {})
      done = new Promise(resolve => {
        let settled = false
        const finish = (exitCode) => { if (!settled) { settled = true; resolve(exitCode) } }
        child.once('error', error => {
          failed = true
          failureMessage = error.message
          finish(1)
        })
        child.once('close', finish)
      })
      const initializeId = randomUUID()
      const initializeTimeout = setTimeout(() => {
        failed = true
        failureMessage = 'Claude Code did not initialize within 10 seconds.'
        terminateChild(child)
      }, 10_000)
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
            if (event.type === 'assistant') {
              const messageBlocks = blocks(event.message)
              if (messageBlocks.some(block => block.type === 'thinking' && block.thinking)) running.thought = ''
              if (textOf(messageBlocks)) running.partial = ''
            }
          } else if (event.event?.delta?.type === 'thinking_delta' && typeof event.event.delta.thinking === 'string') {
            running.thought += event.event.delta.thinking
          } else if (event.event?.delta?.type === 'text_delta') running.partial += event.event.delta.text
          else continue
          notify(id, shellChanged)
        }
      } finally {
        clearTimeout(initializeTimeout)
      }
    } catch (error) {
      failed = true
      failureMessage = error.message
      running.terminate?.()
    } finally {
      code = await done
    }
    const status = running.stopping ? 'interrupted' : !failed && code === 0 && result && !result.is_error ? 'completed' : 'failed'
    const error = status === 'failed'
      ? (typeof result?.result === 'string' && result.result.slice(0, 500)) || stderrTail.trim().slice(-500) ||
        failureMessage.slice(0, 500) || 'Claude Code failed to respond. Check the Mac Claude Code login and workspace.'
      : null
    try {
      await index(true)
      update(id, row, { held: status !== 'completed' && !running.promoteQueued, last: { ...job, status, endedAt: timestamp(), error } })
    } finally {
      active.delete(id)
      revision++
      notify(id, true)
    }
    if (status === 'completed' || running.promoteQueued) kick(id)
  }
  function kick(id) {
    void deliverNext(id).catch(error => console.error('Claude Code bridge:', error.code ?? error.name))
  }
  function startNow(id, row, next, accepted) {
    if (active.has(id) || row.data?.held || row.data?.last?.status === 'running') return false
    void start(id, { row, next, accepted }).catch(error => console.error('Claude Code bridge:', error.code ?? error.name))
    return active.has(id)
  }
  async function prompt(id, requestId, text, images = []) {
    return queuePrompt({ lookup, session, update, kick, startNow }, id, requestId, text, images)
  }

  async function refreshSessionFile(id, path, info) {
    try {
      const version = info.mtimeMs + ':' + info.size + ':' + info.ino
      let cached = metadata.get(path)
      if (cached?.version !== version) {
        const parsed = await readSession(path, sessionId(id), info, cached?.state ?? null)
        cached = { version, row: parsed.row, state: parsed.state }
        metadata.set(path, cached)
      }
      if (cached.row) {
        const next = new Map(sessions)
        next.set(id, cached.row)
        sessions = next
        indexedAt = Date.now()
      }
      return cached.row
    } catch (error) {
      if (!['ENOENT', 'ELOOP', 'EACCES'].includes(error.code)) throw error
      return null
    }
  }

  let sharedSessionsWatcher = null
  let sharedSessionsDebounce = null
  const sessionsWatchListeners = new Set()
  function ensureSessionsWatcher() {
    if (sharedSessionsWatcher) return
    try {
      sharedSessionsWatcher = watchFs(join(home, 'sessions'), { persistent: false }, () => {
        for (const listener of sessionsWatchListeners) listener()
        if (sharedSessionsDebounce) return
        sharedSessionsDebounce = setTimeout(async () => {
          sharedSessionsDebounce = null
          await index(true).catch(() => {})
          revision++
          notify(null, true)
        }, 150)
        sharedSessionsDebounce.unref?.()
      })
      sharedSessionsWatcher.on('error', () => {
        try { sharedSessionsWatcher?.close() } catch {}
        sharedSessionsWatcher = null
      })
    } catch {
      sharedSessionsWatcher = null
    }
  }

  function startWatching(id) {
    if (followers.has(id)) return
    let version = ''
    let busy = false
    let checking = false
    let dirty = false
    let debounce = null
    let watchedPath = null
    let logWatcher = null
    let stopped = false
    const triggerCheck = () => {
      if (stopped || debounce) return
      debounce = setTimeout(() => {
        debounce = null
        void check()
      }, 80)
      debounce.unref?.()
    }
    const entry = {
      busy: false,
      timer: null,
      stop() {
        stopped = true
        clearInterval(entry.timer)
        clearTimeout(debounce)
        debounce = null
        sessionsWatchListeners.delete(triggerCheck)
        try { logWatcher?.close() } catch {}
        logWatcher = null
        followers.delete(id)
      },
    }
    sessionsWatchListeners.add(triggerCheck)
    const ensureWatchers = (path) => {
      if (stopped) return
      if (path && path !== watchedPath) {
        try { logWatcher?.close() } catch {}
        watchedPath = path
        try {
          logWatcher = watchFs(path, { persistent: false }, () => triggerCheck())
          logWatcher.on('error', () => {
            try { logWatcher?.close() } catch {}
            logWatcher = null
            watchedPath = null
          })
        } catch {
          logWatcher = null
          watchedPath = null
        }
      }
      ensureSessionsWatcher()
    }
    const check = async () => {
      if (stopped || active.has(id)) return
      if (checking) {
        dirty = true
        return
      }
      checking = true
      try {
        const child = childRef(id)
        if (child) {
          const parent = await lookup(child[1]).catch(() => null)
          if (!parent?.path || stopped) return
          const path = join(agentDirectory(parent), 'agent-' + child[2] + '.jsonl')
          ensureWatchers(path)
          const info = await stat(path).catch(() => null)
          if (!info || stopped) return
          const next = info.mtimeMs + ':' + info.size + ':' + info.ino
          if (version && next !== version) notify(id, false)
          version = next
          return
        }
        let row = session(id)
        if (!row?.path) {
          await index(true).catch(() => {})
          if (stopped) return
          row = session(id)
        }
        ensureWatchers(row?.path)
        let changed = false
        let shellChanged = false
        if (row?.path) {
          const info = await stat(row.path).catch(() => null)
          if (info) {
            const next = info.mtimeMs + ':' + info.size + ':' + info.ino
            if (version && next !== version) {
              changed = true
              const prevUserId = row.latestUserMessageId
              const prevQueued = row.desktopQueueCount ?? 0
              const prevBackground = row.pendingBackground?.length ?? 0
              const prevSubagents = row.desktopActiveSubagentCount ?? 0
              const updated = await refreshSessionFile(id, row.path, info).catch(() => null)
              if (updated && (
                updated.latestUserMessageId !== prevUserId ||
                (updated.desktopQueueCount ?? 0) !== prevQueued ||
                (updated.backgroundTasks?.length ?? 0) !== prevBackground ||
                (updated.activeSubagentCount ?? 0) !== prevSubagents
              )) {
                shellChanged = true
              }
            }
            version = next
          }
        }
        const live = await liveSessionRecord(id).catch(() => null)
        const nextBusy = Boolean(live && live.status !== 'idle')
        if (nextBusy !== busy) {
          busy = nextBusy
          entry.busy = nextBusy
          changed = true
          shellChanged = true
        }
        if (changed) {
          if (shellChanged) revision++
          notify(id, shellChanged)
        }
      } finally {
        checking = false
        if (dirty && !stopped) {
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

  function readHistory(path, id, info) {
    const version = info.mtimeMs + ':' + info.size + ':' + info.ino
    let entry = histories.get(path)
    if (entry?.version !== version) {
      const prior = entry
      const next = { version, read: null }
      next.read = (async () => {
        const previousState = prior?.read ? await prior.read.catch(() => null) : null
        let cloned = null
        if (previousState && previousState.ino === info.ino && info.size >= previousState.offset) {
          if (info.size === previousState.offset) return previousState
          const calls = new Map()
          const turns = previousState.turns.map(turn => {
            const items = turn.items.map(item => {
              const copy = { ...item }
              if (copy.toolUseId && previousState.calls.get(copy.toolUseId) === item) {
                calls.set(copy.toolUseId, copy)
              }
              return copy
            })
            return { ...turn, items }
          })
          cloned = {
            ...previousState,
            turns,
            calls,
            desktopQueue: [...(previousState.desktopQueue ?? [])],
          }
        }
        return await readTurnsIncremental(path, id, info, cloned)
      })().catch((error) => {
        if (histories.get(path) === next) histories.delete(path)
        throw error
      })
      entry = next
      histories.delete(path)
      histories.set(path, entry)
      if (histories.size > 32) histories.delete(histories.keys().next().value)
    }
    return entry.read
  }

  function close() {
    clearTimeout(sharedSessionsDebounce)
    sharedSessionsDebounce = null
    try { sharedSessionsWatcher?.close() } catch {}
    sharedSessionsWatcher = null
    sessionsWatchListeners.clear()
    for (const entry of [...followers.values()]) entry.stop()
    for (const running of active.values()) running.terminate?.()
  }

  return {
    catalog,
    close,
    revision: () => revision,
    onCatalogChange,
    async workspaceForThread(id) { return (await lookup(childRef(id)?.[1] ?? id)).cwd },
    follow: followThread,
    usageReport: () => claudeUsageReport(binary, home),
    goCredential: () => claudeGoCredential(home),
    refreshModels,
    providerInfo: () => ({
      instanceId: driver, driver, displayName: 'Claude Code', enabled: true, installed: true,
      version: null, status: 'ready', auth: { status: 'unknown' }, checkedAt: timestamp(), models,
      supportedRuntimeModes: runtimeModes,
    }),
    async create(cwd, requestId, selection = {}) {
      return createBridgeThread({
        cwd, requestId, selection, prefix, label: 'Claude Code', session, save: store.save,
        defaultSlug: model.slug, index, extra: { modelSelectedAt: timestamp(), runtimeModeSelectedAt: timestamp() },
      })
    },
    prompt,
    async detail(id, { bounded, cursor } = {}) {
      const child = childRef(id)
      if (child) {
        const parent = await lookup(child[1])
        if (!parent.path) throw Error('Claude Code child transcript unavailable')
        const path = join(agentDirectory(parent), 'agent-' + child[2] + '.jsonl')
        const info = await stat(path)
        const { turns } = await readHistory(path, id, info)
        const row = {
          id, parentThreadId: parent.id, cwd: parent.cwd, providerInstanceId: driver,
          name: turns[0]?.items[0]?.content[0]?.text?.slice(0, 100) || 'Claude Code',
          model: parent.model, runtimeMode: parent.runtimeMode,
          createdAt: turns[0]?.startedAt ?? info.mtimeMs / 1000, updatedAt: info.mtimeMs / 1000,
        }
        return paginateDetail({ id, row, turns, modelSlug: model.slug, boundedTurns: 4,
          bounded, cursor, label: 'Claude Code', applySummary })
      }
      const row = await lookup(id)
      // A desktop session may have moved into a new log since the catalog was loaded.
      await index()
      const current = session(id) ?? row
      const running = current.running
      // A background shell cannot outlive the session process; without a live record its
      // task is stale even when the transcript never received a stop notification.
      const live = running ? true : Boolean(await liveSessionRecord(id).catch(() => null))
      current.live = live
      const job = running?.job ?? current.data?.last
      let history = []
      let desktopQueue = []
      if (current.path) {
        const info = await stat(current.path).catch((error) => {
          if (error.code === 'ENOENT') return null
          throw error
        })
        if (info) {
          try {
            const state = await readHistory(current.path, id, info)
            history = state?.turns ?? []
            desktopQueue = state?.desktopQueue ?? []
          } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
      }
      const stoppedBackground = new Set(current.data?.stoppedBackgroundTasks ?? [])
      const turns = history.map(turn => {
        let changed = false
        for (const item of turn.items) {
          if (item.type === 'commandExecution' && item.status === 'inProgress' &&
              ((item.toolUseId && stoppedBackground.has(item.toolUseId)) || (!live && item.backgroundTaskId))) {
            changed = true
            break
          }
        }
        if (!changed) return turn
        return {
          ...turn,
          items: turn.items.map(item => {
            if (item.type !== 'commandExecution' || item.status !== 'inProgress') return item
            const stopped = item.toolUseId && stoppedBackground.has(item.toolUseId)
            if (!stopped && (live || !item.backgroundTaskId)) return item
            return { ...item, status: 'interrupted', completedAtMs: Date.now() }
          }),
        }
      })
      if (job) {
        const fallback = turnFor(id, job.id, job.text, job.at)
        const recorded = turns.find(turn => turn.id === fallback.id)
        const turn = recorded ?? fallback
        if (running) {
          const live = { ...running.turn, items: [...running.turn.items] }
          if (running.thought) live.items.push({ type: 'reasoning', id: id + ':thought', summary: [], content: [running.thought], at: timestamp() })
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
      if (!running && followers.get(id)?.busy && turns.length > 0 &&
          current.latestUserMessageId && current.latestUserMessageId !== current.data?.last?.id) {
        const lastTurn = turns.at(-1)
        if (lastTurn.id === id + ':run:' + current.latestUserMessageId) {
          turns[turns.length - 1] = { ...lastTurn, status: 'inProgress', completedAt: null }
        }
      }
      await linkAgentLogs(current, turns, agentToolIds)
      const rowForProjection = desktopQueue.length
        ? { ...current, data: { ...current.data, queue: [...(current.data?.queue ?? []), ...desktopQueue] } }
        : current
      return paginateDetail({ id, row: rowForProjection, turns, running, job, modelSlug: model.slug, boundedTurns: 4,
        bounded, cursor, label: 'Claude Code', applySummary })
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      await lookup(id)
      const row = session(id)
      if ((command.type === 'thread.stop' || command.type === 'run.interrupt') &&
          row?.data?.last?.delegated && row.data.last.status === 'running' && !row.running)
        throw Error('This turn is running in the desktop Claude session; stop it there')
      if ((command.type === 'thread.stop' || command.type === 'run.interrupt') && !row?.running) {
        const tasks = row?.pendingBackground ?? []
        if (tasks.length > 0) {
          const stopped = []
          for (const task of tasks) {
            if (!await stopProcess(task.outputPath)) throw Error('Could not stop background work on the Mac')
            stopped.push(task.taskId)
          }
          const previous = row.data?.stoppedBackgroundTasks ?? []
          update(id, row, { stoppedBackgroundTasks: [...new Set([...previous, ...stopped])].slice(-100) })
          return
        }
      }
      if (dispatchBridgeCommand(command, {
        id, row, update, kick, label: 'Claude Code',
        touch: () => { revision++; notify(id, true) },
      })) return
      const modelChange = () => {
        const { chosen, effort } = selectBridgeModel({
          models, selection: command.modelSelection, driver, label: 'Claude Code',
        })
        return { model: chosen.slug, effort: effort ?? null, modelSelectedAt: timestamp() }
      }
      switch (command.type) {
        case 'thread.runtime-mode.set': {
          if (!runtimeModes.includes(command.runtimeMode))
            throw Error('That Claude Code runtime mode is unavailable')
          // A running turn keeps the mode it started with; the change lands on the next turn.
          return update(id, row, { runtimeMode: command.runtimeMode, runtimeModeSelectedAt: timestamp() })
        }
        case 'thread.model-selection.set':
          return update(id, row, modelChange())
        case 'message.dispatch':
          if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
              command.deliveryIntent === 'restart' || typeof command.text !== 'string' ||
              (!command.text.trim() && !attachments?.files.length && !attachments?.images.length) ||
              typeof command.messageId !== 'string' || !uuid.test(command.messageId))
            throw Error('This Claude Code connection cannot send this message')
          if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active')
            throw Error('Queue a follow-up to send it after the Claude Code turn')
          if (row.data?.accepted?.includes(command.messageId)) return
          const changes = command.modelSelection ? modelChange() : {}
          if (command.runtimeMode !== undefined) {
            if (!runtimeModes.includes(command.runtimeMode))
              throw Error('That Claude Code runtime mode is unavailable')
            changes.runtimeMode = command.runtimeMode
            changes.runtimeModeSelectedAt = timestamp()
          }
          if (Object.keys(changes).length) update(id, row, changes)
          return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
      }
      throw Error('This operation is unavailable for Claude Code chats')
    },
  }
}
