import { watch as watchFs } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'

const SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/'
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_DISCOVERY_TTL_MS = 10_000
const DEFAULT_MODELS_TTL_MS = 60_000
const MAX_STEPS_RESPONSE_BYTES = 16 * 1024 * 1024

const TERMINAL_CASCADE_STATUSES = new Set([
  'CASCADE_RUN_STATUS_IDLE',
  'CASCADE_RUN_STATUS_ERROR',
  'CASCADE_RUN_STATUS_UNLOADED',
  'CASCADE_RUN_STATUS_CANCELLED',
  'CASCADE_RUN_STATUS_CANCELED',
  'CASCADE_RUN_STATUS_FAILED',
  'CASCADE_RUN_STATUS_COMPLETED',
  'IDLE',
  'ERROR',
  'UNLOADED',
  'CANCELLED',
  'CANCELED',
  'FAILED',
  'COMPLETED',
])

const GENERATING_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_GENERATING',
  'CORTEX_STEP_STATUS_RUNNING',
  'CORTEX_STEP_STATUS_PENDING',
  'CORTEX_STEP_STATUS_IN_PROGRESS',
  'GENERATING',
  'RUNNING',
  'PENDING',
  'IN_PROGRESS',
])

const FAILED_STEP_STATUSES = new Set([
  'CORTEX_STEP_STATUS_ERROR',
  'CORTEX_STEP_STATUS_FAILED',
  'CORTEX_STEP_STATUS_CANCELLED',
  'CORTEX_STEP_STATUS_CANCELED',
  'ERROR',
  'FAILED',
  'CANCELLED',
  'CANCELED',
])

function defaultPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

export function isTerminalCascadeStatus(status) {
  if (typeof status !== 'string' || !status) return false
  const upper = status.toUpperCase()
  if (TERMINAL_CASCADE_STATUSES.has(upper)) return true
  return upper.endsWith('_IDLE') || upper.endsWith('_ERROR') || upper.endsWith('_UNLOADED') ||
    upper.endsWith('_CANCELLED') || upper.endsWith('_CANCELED') || upper.endsWith('_FAILED')
}

export function isGeneratingStepStatus(status) {
  if (typeof status !== 'string' || !status) return false
  const upper = status.toUpperCase()
  if (GENERATING_STEP_STATUSES.has(upper)) return true
  return upper.includes('GENERATING') || upper.includes('RUNNING') || upper.includes('PENDING')
}

export function isFailedStepStatus(status) {
  if (typeof status !== 'string' || !status) return false
  const upper = status.toUpperCase()
  if (FAILED_STEP_STATUSES.has(upper)) return true
  return upper.includes('ERROR') || upper.includes('FAILED')
}

function normalizeStepType(type) {
  if (typeof type !== 'string') return ''
  return type.replace(/^CORTEX_STEP_TYPE_/i, '').toUpperCase()
}

function parseTimestampMs(value) {
  if (typeof value === 'string' && value.trim()) {
    const ms = Date.parse(value)
    if (Number.isFinite(ms)) return ms
  } else if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000
  } else if (value && typeof value === 'object') {
    const secs = Number(value.seconds)
    const nanos = Number(value.nanos || 0)
    if (Number.isFinite(secs) && secs > 0 && Number.isFinite(nanos) && nanos >= 0 && nanos < 1e9) {
      return secs * 1000 + Math.floor(nanos / 1e6)
    }
  }
  return null
}

function parseTimestamp(value, fallbackSec) {
  const ms = parseTimestampMs(value)
  if (ms != null && Math.abs(ms) <= 8.64e15) return new Date(ms).toISOString()
  const sec = Number.isFinite(fallbackSec) && fallbackSec > 0 ? fallbackSec : Date.now() / 1000
  return new Date(sec * 1000).toISOString()
}

const STEP_METADATA_KEYS = new Set([
  'type',
  'status',
  'metadata',
  'taskDetails',
  'errorDetails',
  'permissions',
  'renderInfo',
])

export function extractBackgroundTaskDetails(step) {
  const details = step?.taskDetails
  if (!details || typeof details !== 'object') return null
  const taskId = typeof details.id === 'string' ? details.id.trim() : ''
  if (!taskId) return null
  const rawDesc = [details.summary, details.toolSummary, details.description, details.command]
    .find(value => typeof value === 'string' && value.trim())
  const description = rawDesc ? rawDesc.trim().replace(/\s+/g, ' ').slice(0, 200) : ''
  const progress = typeof details.progress === 'string' ? details.progress : ''
  const createdAtMs = parseTimestampMs(step.metadata?.createdAt ?? step.metadata?.completedAt)
  return { taskId, description, progress, createdAtMs }
}

export function isBackgroundTaskStep(step) {
  const id = step?.taskDetails?.id
  return typeof id === 'string' && id.trim().length > 0
}

function taskResolutionStatus(text) {
  if (/was cancel(?:ed|led)\b/i.test(text)) return 'interrupted'
  if (/failed\b/i.test(text)) return 'failed'
  return 'completed'
}

export function extractResolvedBackgroundTask(step) {
  const type = normalizeStepType(step?.type)
  if (type === 'SYSTEM_MESSAGE') {
    const msg = typeof step.systemMessage?.message === 'string' ? step.systemMessage.message
      : typeof step.message === 'string' ? step.message : ''
    if (!msg) return null
    const match = /Task id "([^"]+)" (finished|was canceled|was cancelled|failed)\b/i.exec(msg)
    if (match) {
      return { taskId: match[1].trim(), status: taskResolutionStatus(match[2]) }
    }
    const senderMatch = /sender=([^\s]+\/task-\d+)/i.exec(msg)
    if (senderMatch) {
      const outcome = /(finished with result:|was canceled|was cancelled|failed with)/i.exec(msg)
      if (outcome) {
        return { taskId: senderMatch[1].trim(), status: taskResolutionStatus(outcome[1]) }
      }
    }
    return null
  }
  if (type === 'GENERIC' && /^(?:CORTEX_STEP_STATUS_)?(?:DONE|COMPLETED|SUCCEEDED)$/i.test(step.status)) {
    const args = step.generic?.args
    if (args?.Action === 'kill' && typeof args?.TaskId === 'string' && args.TaskId.trim()) {
      return { taskId: args.TaskId.trim(), status: 'interrupted' }
    }
  }
  return null
}

export function collectActiveBackgroundTasks(steps, { minCreatedAtMs = null, initialTasks = [] } = {}) {
  // Replay Hub evidence over the SQLite snapshot in order. A completion can
  // arrive in the Hub before the IDE has flushed its local database.
  const active = new Map(initialTasks.map(task => [task.taskId, task]))
  if (!Array.isArray(steps)) return [...active.values()]
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    const details = extractBackgroundTaskDetails(step)
    if (details) {
      if (isGeneratingStepStatus(step.status)) {
        if (minCreatedAtMs == null || details.createdAtMs == null || details.createdAtMs >= minCreatedAtMs) {
          active.set(details.taskId, {
            taskId: details.taskId,
            kind: 'background_task',
            ...(details.description ? { description: details.description } : {}),
          })
        }
      } else {
        active.delete(details.taskId)
      }
    }
    const resolved = extractResolvedBackgroundTask(step)
    if (resolved) active.delete(resolved.taskId)
  }
  return [...active.values()]
}

export function extractStepUserText(step) {
  const input = step?.userInput
  if (!input || typeof input !== 'object') return ''
  if (Array.isArray(input.items) && input.items.length > 0) {
    const parts = input.items
      .map(item => (typeof item?.text === 'string' ? item.text : ''))
      .filter(Boolean)
    if (parts.length > 0) return parts.join('\n')
  }
  if (typeof input.userResponse === 'string' && input.userResponse) return input.userResponse
  if (typeof input.text === 'string' && input.text) return input.text
  return ''
}

export function extractStepError(step) {
  const err = step?.errorMessage?.error ?? step?.errorMessage ?? step?.error
  if (!err) return ''
  if (typeof err === 'string') return err
  const message = err.userErrorMessage || err.shortError || err.message || err.fullError || ''
  if (typeof message === 'string' && message.trim()) return message.trim()
  return ''
}

function compactText(text, limit = 1600, isError = false) {
  if (typeof text !== 'string' || !text) return ''
  if (isError) return text.length > 2000 ? '…' + text.slice(-2000) : text
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function compactToolArguments(value, depth = 0) {
  if (typeof value === 'string') return value.length > 1600 ? value.slice(0, 1600) + '…' : value
  if (value == null || typeof value !== 'object') return value
  if (depth >= 5) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 60).map(item => compactToolArguments(item, depth + 1))
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (/^(inlineData|base64|dataUri)$/i.test(key) && typeof item === 'string' && item.length > 256) {
      out[key] = '[truncated]'
      continue
    }
    out[key] = compactToolArguments(item, depth + 1)
  }
  return out
}

function normalizeModelCatalog(raw) {
  const root = raw?.response && typeof raw.response === 'object' && !Array.isArray(raw.response)
    ? raw.response : raw
  const bySlug = new Map()
  const addEntry = (slug, entry) => {
    if (!entry || typeof entry !== 'object') return
    const enumModel = entry.model ?? entry.modelOrAlias?.model ?? entry.enumModel ?? null
    if (enumModel == null || enumModel === '') return
    const record = {
      enumModel,
      slug: typeof slug === 'string' && slug ? slug : String(enumModel),
      displayName: typeof entry.label === 'string' ? entry.label
        : typeof entry.displayName === 'string' ? entry.displayName
          : typeof entry.name === 'string' ? entry.name : String(slug || enumModel),
      thinkingLevel: entry.thinkingLevel ?? null,
      quotaInfo: entry.quotaInfo ?? null,
    }
    const keys = [
      slug,
      entry.id,
      entry.slug,
      entry.modelId,
      entry.alias,
      entry.modelOrAlias?.alias,
      typeof enumModel === 'string' ? enumModel : null,
    ].filter(k => typeof k === 'string' && k.trim())
    for (const key of keys) {
      bySlug.set(key.trim(), record)
      bySlug.set(key.trim().toLowerCase(), record)
    }
  }

  if (Array.isArray(root?.clientModelConfigs)) {
    for (const entry of root.clientModelConfigs) addEntry(entry?.modelId ?? entry?.id ?? entry?.slug ?? entry?.modelOrAlias?.alias, entry)
  }
  if (Array.isArray(root?.models)) {
    for (const entry of root.models) addEntry(entry?.modelId ?? entry?.id ?? entry?.slug, entry)
  } else if (root?.models && typeof root.models === 'object') {
    for (const [slug, entry] of Object.entries(root.models)) addEntry(slug, entry)
  }
  if (root && typeof root === 'object' && !Array.isArray(root)) {
    for (const [key, value] of Object.entries(root)) {
      if (key === 'models' || key === 'clientModelConfigs' || key === 'agentModelSorts') continue
      if (value && typeof value === 'object' && !Array.isArray(value) && ('model' in value || 'modelOrAlias' in value)) {
        addEntry(key, value)
      }
    }
  }
  return bySlug
}

export function buildTurnsFromHubSteps(threadId, steps, fallbackTs = Date.now() / 1000) {
  if (!Array.isArray(steps) || steps.length === 0) return []
  const turns = []
  const taskItems = new Map()
  function settleTask(taskId, status) {
    const pending = taskItems.get(taskId)
    if (!pending) return
    for (const item of pending) item.status = status
    taskItems.delete(taskId)
  }
  function appendTool(turn, item, task, completedSec) {
    turn.items.push(item)
    if (task && item.status === 'inProgress') {
      const pending = taskItems.get(task.taskId) ?? []
      pending.push(item)
      taskItems.set(task.taskId, pending)
    } else if (task) {
      settleTask(task.taskId, item.status)
    } else if (item.status === 'inProgress') {
      turn.status = 'inProgress'
      turn.completedAt = null
    }
    if (turn.status !== 'inProgress' && Number.isFinite(completedSec)) {
      turn.completedAt = Math.max(turn.completedAt ?? turn.startedAt, completedSec)
    }
  }
  let currentTurn = null

  const ensureTurn = (idx, at) => {
    if (!currentTurn) {
      const sec = Date.parse(at) / 1000
      currentTurn = {
        id: `${threadId}:ls:${idx}`,
        startedAt: Number.isFinite(sec) ? sec : fallbackTs,
        completedAt: Number.isFinite(sec) ? sec : fallbackTs,
        status: 'completed',
        items: [],
      }
      turns.push(currentTurn)
    }
    return currentTurn
  }

  for (let idx = 0; idx < steps.length; idx++) {
    const step = steps[idx]
    if (!step || typeof step !== 'object') continue
    const type = normalizeStepType(step.type)
    const at = parseTimestamp(step.metadata?.createdAt ?? step.metadata?.completedAt, fallbackTs)
    const atSec = Date.parse(at) / 1000
    const completedAt = step.metadata?.completedAt ? parseTimestamp(step.metadata.completedAt, fallbackTs) : at
    const completedSec = Date.parse(completedAt) / 1000
    const generating = isGeneratingStepStatus(step.status)
    const failed = isFailedStepStatus(step.status)

    // A child trajectory starts with the parent's assignment, delivered as an agent
    // message. Only render the addressed content, never the surrounding system text.
    const assignment = idx === 0 && type === 'SYSTEM_MESSAGE' &&
      step.systemMessage?.eventType === 'agent_message' ? step.systemMessage.agentMessage : null
    const initialPrompt = assignment && threadId === 'antigravity:' + assignment.recipient &&
      typeof assignment.content === 'string' ? assignment.content : ''
    if (assignment && !initialPrompt.trim()) continue
    if (type === 'USER_INPUT' || initialPrompt.trim()) {
      const text = initialPrompt || extractStepUserText(step)
      if (!text.trim()) continue
      currentTurn = {
        id: `${threadId}:ls:${idx}`,
        startedAt: Number.isFinite(atSec) ? atSec : fallbackTs,
        completedAt: Number.isFinite(completedSec) ? completedSec : (Number.isFinite(atSec) ? atSec : fallbackTs),
        status: 'completed',
        items: [{
          type: 'userMessage',
          id: `${threadId}:ls-user:${idx}`,
          content: [{ type: 'text', text }],
          at,
        }],
      }
      turns.push(currentTurn)
      continue
    }

    if (type === 'PLANNER_RESPONSE') {
      const turn = ensureTurn(idx, at)
      const planner = step.plannerResponse ?? {}
      const thinking = typeof planner.thinking === 'string' ? planner.thinking : ''
      const response = typeof planner.response === 'string' && planner.response
        ? planner.response
        : typeof planner.modifiedResponse === 'string' ? planner.modifiedResponse : ''
      if (thinking.trim()) {
        turn.items.push({
          type: 'reasoning',
          id: `${threadId}:ls-thought:${idx}`,
          summary: [],
          content: [thinking],
          at,
        })
      }
      if (response) {
        turn.items.push({
          type: 'agentMessage',
          id: `${threadId}:ls-agent:${idx}`,
          text: response,
          streaming: generating,
          at,
        })
      }
      if (generating) {
        turn.status = 'inProgress'
        turn.completedAt = null
      } else if (Number.isFinite(completedSec)) {
        turn.completedAt = Math.max(turn.completedAt ?? turn.startedAt, completedSec)
      }
      continue
    }

    if (type === 'RUN_COMMAND') {
      const turn = ensureTurn(idx, at)
      const bgTask = extractBackgroundTaskDetails(step)
      const cmd = step.runCommand ?? {}
      const command = typeof cmd.commandLine === 'string' ? cmd.commandLine
        : typeof cmd.command === 'string' ? cmd.command : ''
      const rawOut = typeof cmd.combinedOutput?.full === 'string' ? cmd.combinedOutput.full
        : typeof cmd.output === 'string' ? cmd.output
          : bgTask?.progress ?? ''
      const status = failed ? 'failed' : generating ? 'inProgress' : 'completed'
      const item = {
        type: 'commandExecution',
        id: `${threadId}:ls-cmd:${idx}`,
        tool: 'run_command',
        command,
        arguments: { CommandLine: command },
        output: '',
        aggregatedOutput: compactText(rawOut, 1600, failed),
        status,
        at,
      }
      appendTool(turn, item, bgTask, generating ? atSec : completedSec)
      continue
    }

    if (type === 'ERROR_MESSAGE') {
      const turn = ensureTurn(idx, at)
      const message = extractStepError(step) || 'Antigravity returned an error.'
      turn.status = 'failed'
      turn.error = message
      turn.items.push({
        type: 'agentMessage',
        id: `${threadId}:ls-error:${idx}`,
        text: message,
        streaming: false,
        at,
      })
      if (Number.isFinite(completedSec)) {
        turn.completedAt = Math.max(turn.completedAt ?? turn.startedAt, completedSec)
      }
      continue
    }

    // The Hub returns parallel arrays, one result per requested role. Keep the
    // same item IDs while the results arrive, including for multi-agent calls.
    const invocation = step.invokeSubagent
    if (type === 'INVOKE_SUBAGENT' && Array.isArray(invocation?.subagents) && invocation.subagents.length) {
      const turn = ensureTurn(idx, at)
      for (const [index, agent] of invocation.subagents.entries()) {
        const result = invocation.results?.[index]
        appendTool(turn, {
          type: 'providerSubagent',
          id: threadId + ':ls-tool:' + idx + (index ? ':' + index : ''),
          tool: 'invoke_subagent',
          title: [agent?.role, agent?.typeName].find(value => typeof value === 'string' && value.trim()) || 'Subagent',
          prompt: typeof agent?.initialPrompt === 'string' ? agent.initialPrompt : '',
          childConversationId: result?.conversationId,
          output: typeof result?.output === 'string' ? compactText(result.output, 8000, failed) : '',
          status: failed ? 'failed' : generating ? 'inProgress' : 'completed',
          at, startedAtMs: atSec * 1000, completedAtMs: completedSec * 1000,
        }, null, completedSec)
      }
      continue
    }

    if (type && type !== 'CHECKPOINT' && type !== 'EPHEMERAL_MESSAGE' && type !== 'CONVERSATION_HISTORY') {
      const resolved = extractResolvedBackgroundTask(step)
      if (resolved) settleTask(resolved.taskId, resolved.status)
      const turn = ensureTurn(idx, at)
      const bgTask = extractBackgroundTaskDetails(step)
      const toolStatus = failed ? 'failed' : generating ? 'inProgress' : 'completed'
      const subagent = type.includes('SUBAGENT')
      const toolName = type.toLowerCase()
      const payloadKey = Object.keys(step).find(k => !STEP_METADATA_KEYS.has(k))
      const payload = payloadKey ? step[payloadKey] : (step.taskDetails ?? {})
      const rawOutput = typeof payload?.output === 'string' ? payload.output
        : typeof payload?.result === 'string' ? payload.result
          : bgTask?.progress ?? ''
      const item = {
        type: subagent ? 'providerSubagent' : 'claudeTool',
        id: `${threadId}:ls-tool:${idx}`,
        tool: toolName,
        arguments: payload && typeof payload === 'object' ? compactToolArguments(payload) : {},
        output: compactText(rawOutput, subagent ? 8000 : 1600, failed),
        aggregatedOutput: '',
        status: toolStatus,
        at,
        ...(subagent ? {
          childConversationId: payload?.childConversationId ?? payload?.subagentConversationId ?? payload?.conversationId,
          title: (typeof payload?.role === 'string' && payload.role.trim()) ||
            (typeof payload?.title === 'string' && payload.title.trim()) || 'Subagent',
          prompt: typeof payload?.prompt === 'string' ? payload.prompt : '',
          startedAtMs: Date.parse(at) || Date.now(),
        } : {}),
      }
      appendTool(turn, item, bgTask, generating ? atSec : completedSec)
    }
  }

  for (const turn of turns) if (turn.status === 'inProgress') turn.completedAt = null
  return turns
}

function postLocalJson({ host, port, path, headers, payload, timeoutMs, maxBytes, requestImpl }) {
  return new Promise((resolve, reject) => {
    const bodyBuf = Buffer.from(JSON.stringify(payload ?? {}), 'utf8')
    let settled = false
    const finish = (err, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(result)
    }

    const req = requestImpl({
      hostname: host,
      port,
      path,
      method: 'POST',
      headers: {
        ...headers,
        'Content-Length': String(bodyBuf.length),
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      const contentLength = Number(res.headers?.['content-length'])
      if (maxBytes && Number.isFinite(contentLength) && contentLength > maxBytes) {
        res.destroy()
        const error = new Error(`Antigravity Hub response exceeded ${maxBytes} bytes`)
        error.code = 'HUB_STEPS_OVERSIZED'
        error.hubReached = true
        return finish(error)
      }
      const chunks = []
      let totalBytes = 0
      res.on('data', (chunk) => {
        totalBytes += chunk.length
        if (maxBytes && totalBytes > maxBytes) {
          res.destroy()
          const error = new Error(`Antigravity Hub response exceeded ${maxBytes} bytes`)
          error.code = 'HUB_STEPS_OVERSIZED'
          error.hubReached = true
          return finish(error)
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        finish(null, { status, text: Buffer.concat(chunks).toString('utf8') })
      })
      res.on('error', (cause) => {
        const error = new Error(`Antigravity Hub response error: ${cause?.message ?? cause}`)
        error.hubReached = true
        error.cause = cause
        finish(error)
      })
    })

    const timer = setTimeout(() => {
      req.destroy()
      const error = new Error(`Antigravity Hub timed out after ${timeoutMs}ms`)
      error.hubReached = false
      error.code = 'HUB_TIMEOUT'
      finish(error)
    }, timeoutMs)
    timer.unref?.()

    req.on('error', (cause) => {
      const error = new Error(`Antigravity Hub unreachable: ${cause?.message ?? cause}`)
      error.hubReached = false
      error.cause = cause
      finish(error)
    })

    req.end(bodyBuf)
  })
}

export function createAntigravityHub({
  daemonDirs = [],
  requestImpl = httpRequest,
  pidAlive = defaultPidAlive,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  discoveryTtlMs = DEFAULT_DISCOVERY_TTL_MS,
  modelsTtlMs = DEFAULT_MODELS_TTL_MS,
  maxStepsBytes = MAX_STEPS_RESPONSE_BYTES,
} = {}) {
  const dirs = [...new Set(daemonDirs.filter(Boolean))]
  let cachedHub = null
  let discoveredAt = 0
  let discovering = null
  let cachedModels = null
  let modelsFetchedAt = 0
  let closed = false
  const watchers = new Map()

  function invalidate() {
    cachedHub = null
    discoveredAt = 0
    cachedModels = null
    modelsFetchedAt = 0
  }

  function ensureWatchers() {
    if (closed) return
    for (const dir of dirs) {
      if (watchers.has(dir)) continue
      try {
        const watcher = watchFs(dir, { persistent: false }, (_event, filename) => {
          if (filename && !/^(hub|ls)_.*\.json$/i.test(String(filename))) return
          invalidate()
        })
        watcher.on('error', () => {
          try { watcher.close() } catch {}
          watchers.delete(dir)
        })
        watchers.set(dir, watcher)
      } catch {}
    }
  }

  async function rawRpc(hub, method, body, { timeoutMs = requestTimeoutMs, maxBytes = null } = {}) {
    let response
    try {
      response = await postLocalJson({
        host: hub.host,
        port: hub.httpPort,
        path: `${SERVICE_PREFIX}${method}`,
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': hub.csrfToken,
        },
        payload: body,
        timeoutMs,
        maxBytes,
        requestImpl,
      })
    } catch (error) {
      if (!error.hubReached) invalidate()
      throw error
    }

    let data = {}
    if (response.text.trim()) {
      try {
        data = JSON.parse(response.text)
      } catch (cause) {
        const error = new Error(`Antigravity Hub returned invalid JSON for ${method}`)
        error.hubReached = true
        error.httpStatus = response.status
        error.cause = cause
        throw error
      }
    }

    if (response.status < 200 || response.status >= 300) {
      const connectCode = typeof data?.code === 'string' ? data.code.toLowerCase() : ''
      if (response.status === 401 || response.status === 403 || connectCode === 'unauthenticated') {
        invalidate()
      }
      const msg = (typeof data?.message === 'string' && data.message.trim()) ||
        `Antigravity Hub ${method} failed with HTTP ${response.status}`
      const error = new Error(msg)
      error.hubReached = true
      error.httpStatus = response.status
      error.connectCode = connectCode || (response.status === 404 ? 'not_found' : response.status === 429 ? 'resource_exhausted' : '')
      error.details = data?.details ?? null
      if (/4\s*mb|max.*size|utf-?8|too large/i.test(msg)) {
        error.code = 'HUB_STEPS_OVERSIZED'
      }
      throw error
    }

    return data
  }

  async function probeCandidate(entry) {
    const port = Number(entry.httpPort)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    if (typeof entry.csrfToken !== 'string' || !entry.csrfToken.trim()) return null
    if (entry.pid != null && !pidAlive(Number(entry.pid))) return null
    const hub = {
      pid: Number(entry.pid) || 0,
      host: '127.0.0.1',
      httpPort: port,
      csrfToken: entry.csrfToken.trim(),
      lsVersion: typeof entry.lsVersion === 'string' ? entry.lsVersion : null,
      subclientType: typeof entry.subclientType === 'string' ? entry.subclientType : null,
      startedAtMs: Number.isFinite(entry.startedAtMs) ? entry.startedAtMs : null,
      filePath: entry.filePath,
    }
    try {
      const info = await rawRpc(hub, 'GetWorkspaceInfos', {}, { timeoutMs: Math.min(requestTimeoutMs, 3_000) })
      if (!info || typeof info !== 'object') return null
      const validShape = Array.isArray(info.workspaceInfos) ||
        typeof info.homeDirPath === 'string' ||
        typeof info.homeDirUri === 'string'
      return validShape ? hub : null
    } catch {
      return null
    }
  }

  async function discoverHub(force = false) {
    if (closed) return null
    ensureWatchers()
    if (!force && cachedHub && Date.now() - discoveredAt < discoveryTtlMs) {
      if (!cachedHub.pid || pidAlive(cachedHub.pid)) return cachedHub
      invalidate()
    }
    if (discovering) return discovering
    discovering = (async () => {
      const candidates = []
      for (const dir of dirs) {
        const names = await readdir(dir).catch(() => [])
        const matched = names.filter(name => /^(hub|ls)_.*\.json$/i.test(name))
        const stats = await Promise.all(matched.map(async (name) => {
          const filePath = join(dir, name)
          const info = await stat(filePath).catch(() => null)
          return info?.isFile() ? { name, filePath, mtimeMs: info.mtimeMs, isHub: /^hub_/i.test(name) } : null
        }))
        for (const item of stats.filter(Boolean)) candidates.push(item)
      }
      candidates.sort((a, b) => (Number(b.isHub) - Number(a.isHub)) || (b.mtimeMs - a.mtimeMs))
      for (const candidate of candidates) {
        let parsed
        try {
          parsed = JSON.parse(await readFile(candidate.filePath, 'utf8'))
        } catch {
          continue
        }
        const verified = await probeCandidate({ ...parsed, startedAtMs: candidate.mtimeMs, filePath: candidate.filePath })
        if (verified) {
          cachedHub = verified
          discoveredAt = Date.now()
          return verified
        }
      }
      cachedHub = null
      discoveredAt = Date.now()
      return null
    })().finally(() => { discovering = null })
    return discovering
  }

  async function call(method, body, options) {
    const hub = await discoverHub(false)
    if (!hub) {
      const error = new Error('Antigravity Hub is unavailable')
      error.hubReached = false
      error.code = 'HUB_UNAVAILABLE'
      throw error
    }
    return rawRpc(hub, method, body, options)
  }

  async function getAvailableModels({ force = false } = {}) {
    if (!force && cachedModels && Date.now() - modelsFetchedAt < modelsTtlMs) return cachedModels
    const data = await call('GetAvailableModels', {})
    const map = normalizeModelCatalog(data)
    cachedModels = map
    modelsFetchedAt = Date.now()
    return map
  }

  function resolveModelFromMap(map, slug, effort) {
    if (!slug || typeof slug !== 'string') return null
    const trimmed = slug.trim()
    if (!trimmed) return null
    if (/^MODEL_/i.test(trimmed)) return { enumModel: trimmed, slug: trimmed, quotaInfo: null }
    if (!map || map.size === 0) return null
    const candidates = effort
      ? [`${trimmed}-${effort}`, `${trimmed}-${effort}`.toLowerCase(), trimmed, trimmed.toLowerCase()]
      : [trimmed, trimmed.toLowerCase()]
    if (!effort) {
      for (const fallback of ['medium', 'low', 'high', 'xhigh', 'max']) {
        candidates.push(`${trimmed}-${fallback}`, `${trimmed}-${fallback}`.toLowerCase())
      }
    }
    for (const key of candidates) {
      const hit = map.get(key)
      if (hit) return hit
    }
    return null
  }

  return {
    ensureConnected: discoverHub,
    invalidate,
    isAvailable: () => Boolean(cachedHub && (!cachedHub.pid || pidAlive(cachedHub.pid))),
    startedAtMs: () => (cachedHub && (!cachedHub.pid || pidAlive(cachedHub.pid)) ? (cachedHub.startedAtMs ?? null) : null),
    getAvailableModels,
    async resolveModelEnum(slug, effort) {
      const map = await getAvailableModels()
      const hit = resolveModelFromMap(map, slug, effort)
      if (hit) return hit
      const refreshed = await getAvailableModels({ force: true })
      return resolveModelFromMap(refreshed, slug, effort)
    },
    async getConversationStepCount(conversationId) {
      const data = await call('GetConversationMetadata', { conversationId }, { maxBytes: maxStepsBytes })
      // Protobuf JSON omits zero-valued fields for a conversation with no steps yet.
      const count = data?.numSteps ?? (data?.trajectoryId ? 0 : null)
      if (!Number.isSafeInteger(count) || count < 0) throw Error('Antigravity Hub returned no conversation step count.')
      return count
    },
    async getTrajectoryStatus(cascadeId) {
      const data = await call('GetAllCascadeTrajectories', {}, { maxBytes: maxStepsBytes })
      const status = data?.trajectorySummaries?.[cascadeId]?.status
      return typeof status === 'string' ? status : ''
    },
    async getTrajectorySteps(cascadeId, { stepOffset } = {}) {
      const body = { cascadeId, ...(Number.isInteger(stepOffset) ? { stepOffset } : {}) }
      const data = await call('GetCascadeTrajectorySteps', body, { maxBytes: maxStepsBytes })
      return {
        steps: Array.isArray(data?.steps) ? data.steps : [],
        raw: data,
      }
    },
    async sendUserMessage({ cascadeId, text, modelEnum, clientMessageId }) {
      if (typeof text !== 'string' || !text.trim()) {
        const error = new Error('Cannot send an empty message to Antigravity Hub')
        error.hubReached = false
        throw error
      }
      const body = {
        cascadeId,
        items: [{ text }],
        ...(modelEnum != null && modelEnum !== ''
          ? { cascadeConfig: { plannerConfig: { planModel: modelEnum } } }
          : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
      }
      return call('SendUserCascadeMessage', body)
    },
    async cancelCascade(cascadeId) {
      return call('CancelCascadeInvocation', { cascadeId })
    },
    close() {
      closed = true
      invalidate()
      for (const watcher of watchers.values()) {
        try { watcher.close() } catch {}
      }
      watchers.clear()
    },
  }
}
