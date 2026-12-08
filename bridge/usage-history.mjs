import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { glob, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { createZstdDecompress } from 'node:zlib'
import { claudeSettingsEnv } from './usage-accounts.mjs'

const dayMs = 86_400_000
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day
const count = value => Number.isSafeInteger(value) && value > 0 ? value : 0
const total = tokens => tokens.uncachedInputTokens + tokens.cachedInputTokens + tokens.cacheCreationTokens + tokens.outputTokens
const timestamp = value => typeof value === 'number' ? value : Date.parse(value)
const modelName = value => typeof value === 'string' && value.trim() ? value.trim() : 'unknown'
const digest = value => createHash('sha256').update(value).digest('hex')
const fields = ['uncachedInputTokens', 'cachedInputTokens', 'cacheCreationTokens', 'outputTokens', 'reasoningTokens']
const emptyTotals = () => Object.fromEntries(fields.map(key => [key, 0]))

// Standard first-party API rates in USD per million tokens. Unknown routes and special tiers stay unpriced.
const claudeRates = new Map([
  ['claude-opus-5-5', [4, 20, 0.05]], ['claude-sonnet-5-5', [2, 10, 0.05]],
  ['claude-opus-5', [5, 25, 0.1]], ['claude-sonnet-5', [2, 10, 0.1]],
  ['claude-opus-4-8', [5, 25, 0.1]], ['claude-opus-4-7', [5, 25, 0.1]],
  ['claude-opus-4-6', [5, 25, 0.1]], ['claude-sonnet-4-6', [3, 15, 0.1]],
  ['claude-opus-4-5', [5, 25, 0.1]], ['claude-sonnet-4-5', [3, 15, 0.1]],
  ['claude-haiku-4-5', [1, 5, 0.1]],
])
function claudeCost(model, usage, tokens) {
  const rates = claudeRates.get(model.replace(/-\d{8}$/, ''))
  if (!rates || (usage.speed && usage.speed !== 'standard') ||
    (usage.service_tier && usage.service_tier !== 'standard')) return undefined
  const [input, output, cacheRead] = rates
  const longWrites = Math.min(tokens.cacheCreationTokens, count(usage.cache_creation?.ephemeral_1h_input_tokens))
  return (input * (tokens.uncachedInputTokens + tokens.cachedInputTokens * cacheRead +
    (tokens.cacheCreationTokens - longWrites) * 1.25 + longWrites * 2) + output * tokens.outputTokens) / 1e6
}

function codexTokens(usage) {
  const input = count(usage.input_tokens)
  const cached = Math.min(input, count(usage.cached_input_tokens))
  const creation = Math.min(input - cached, count(usage.cache_write_input_tokens))
  return {
    uncachedInputTokens: input - cached - creation, cachedInputTokens: cached, cacheCreationTokens: creation,
    outputTokens: count(usage.output_tokens), reasoningTokens: count(usage.reasoning_output_tokens),
  }
}

export function usageRecords(provider, rows, file = '', priceClaude = true) {
  const records = new Map()
  let model = 'unknown', priorCount = null, session = basename(file), seeded = false, lastAttempt = null
  for (const row of rows) {
    const data = row.payload
    let record, key
    if (provider === 'codex') {
      if (row.type === 'turn_context') model = modelName(data?.model)
      if (row.type === 'session_meta') session = data?.id ?? session
      const usage = data?.info?.last_token_usage
      if (data?.type !== 'token_count' || !usage) continue
      const cumulative = data.info.total_token_usage
      const currentCount = cumulative ? JSON.stringify(codexTokens(cumulative)) : null
      if (currentCount !== null && priorCount === currentCount) continue
      priorCount = currentCount
      const tokens = codexTokens(usage)
      key = JSON.stringify([row.timestamp, model, currentCount, tokens])
      record = { at: timestamp(row.timestamp), model, session, tokens }
    } else if (provider === 'claude') {
      const message = row.message, usage = message?.usage
      if (row.type !== 'assistant' || typeof message?.id !== 'string' || !usage) continue
      model = modelName(message.model)
      const tokens = {
        uncachedInputTokens: count(usage.input_tokens), cachedInputTokens: count(usage.cache_read_input_tokens),
        cacheCreationTokens: count(usage.cache_creation_input_tokens), outputTokens: count(usage.output_tokens),
        reasoningTokens: 0,
      }
      key = message.id
      const previous = records.get(key)
      if (previous) for (const field of fields) tokens[field] = Math.max(tokens[field], previous.tokens[field])
      const costUsd = priceClaude ? claudeCost(model, usage, tokens) : undefined
      record = { at: previous?.at ?? timestamp(row.timestamp), model, session: row.sessionId || session, tokens, costUsd }
    } else if (provider === 'dsh') {
      const event = row.data
      if (row.type === 'session') {
        session = row.id ?? session
        seeded = row.isSeeded === true
      } else if (row.type === 'session/end-seed') {
        seeded = false
      } else if (row.type === 'request/header') {
        model = modelName(event?.header?.config?.model)
      } else if (row.type === 'subagent/descriptor' && model === 'unknown') {
        model = modelName(event?.agentModel)
      } else if (row.type === 'llm/retry-started') {
        lastAttempt = null
      }
      if (seeded || !['assistant/message', 'assistant/attempt'].includes(row.type)) continue
      const usage = event?.usage ?? (Array.isArray(event?.stream) ? event.stream : [])
        .findLast(part => part.chunk?.type === 'usage')?.chunk.usage
      if (!usage) continue
      const tokens = {
        uncachedInputTokens: count(usage.inputTokens), cachedInputTokens: count(usage.cacheReadTokens),
        cacheCreationTokens: count(usage.cacheWriteTokens), outputTokens: count(usage.outputTokens),
        reasoningTokens: count(usage.reasoningTokens),
      }
      const step = `${event.turn}:${event.step}`
      key = lastAttempt?.step === step ? lastAttempt.key : `${session}:${row.seq}`
      lastAttempt = { step, key }
      record = { at: timestamp(row.time), model, session, tokens }
    } else if (provider === 'antigravity') {
      const conversation = row.session ?? (
        file.endsWith(join('.system_generated', 'logs', 'transcript.jsonl'))
          ? basename(dirname(dirname(dirname(file))))
          : session
      )
      if (row.usage) {
        const usage = row.usage
        const tokens = {
          uncachedInputTokens: count(usage.input_tokens),
          cachedInputTokens: count(usage.cache_read_tokens),
          cacheCreationTokens: 0,
          outputTokens: count(usage.output_tokens),
          reasoningTokens: count(usage.thinking_tokens),
        }
        key = `${conversation}:${row.timestamp}`
        record = { at: timestamp(row.timestamp), model: modelName(row.model), session: conversation, tokens }
      } else if (row.created_at) {
        const tokens = {
          uncachedInputTokens: count(row.input_tokens),
          cachedInputTokens: count(row.cache_read_tokens),
          cacheCreationTokens: 0,
          outputTokens: count(row.output_tokens),
          reasoningTokens: count(row.thinking_tokens),
        }
        key = `${conversation}:${row.step_index ?? row.created_at}`
        record = { at: timestamp(row.created_at), model: modelName(row.model), session: conversation, tokens }
      }
    }
    if (record && Number.isFinite(record.at) && total(record.tokens) > 0) records.set(key, record)
  }
  return records
}

async function readRecords(provider, path, priceClaude) {
  const file = createReadStream(path)
  const input = path.endsWith('.zstd') ? createZstdDecompress() : file
  if (file !== input) {
    file.on('error', error => input.destroy(error))
    file.pipe(input)
  }
  let malformed = 0
  const rows = []
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.trim()) continue
      if (
        provider === 'claude' ? !line.includes('"assistant"') :
        provider === 'codex' ? !line.includes('"token_count"') && !line.includes('"session_meta"') && !line.includes('"turn_context"') :
        provider === 'antigravity' ? !(line.includes('"usage"') && line.includes('"timestamp"')) &&
          !(line.includes('"created_at"') && (line.includes('"input_tokens"') || line.includes('"output_tokens"') ||
            line.includes('"cache_read_tokens"') || line.includes('"thinking_tokens"'))) :
        !line.includes('"session') && !line.includes('"request/') && !line.includes('"subagent/') && !line.includes('"assistant/') && !line.includes('"llm/retry-started"')
      ) continue
      try {
        const row = JSON.parse(line)
        const relevant = provider === 'claude' ? row.type === 'assistant' :
          provider === 'codex' ? row.type === 'session_meta' || row.type === 'turn_context' || row.payload?.type === 'token_count' :
          provider === 'antigravity' ? Boolean((row.usage && row.timestamp) || (row.created_at && (row.input_tokens !== undefined || row.output_tokens !== undefined || row.cache_read_tokens !== undefined || row.thinking_tokens !== undefined))) :
          /^(session(?:\/end-seed)?|request\/header|subagent\/descriptor|assistant\/(?:message|attempt)|llm\/retry-started)$/.test(row.type)
        if (!relevant) continue
        // Keep only usage metadata while reading transcripts, even for very large tool outputs.
        if (provider === 'claude') {
          const { id, model, usage } = row.message ?? {}
          rows.push({ type: row.type, timestamp: row.timestamp, sessionId: row.sessionId, message: { id, model, usage } })
        } else if (provider === 'codex') {
          const { type, info, id, model } = row.payload ?? {}
          rows.push({ type: row.type, timestamp: row.timestamp, payload: { type, info, id, model } })
        } else if (provider === 'antigravity') {
          // Keep only usage metadata: brain transcripts also carry full prompts and
          // tool output, which must not stay resident for every scanned file.
          if (row.usage) rows.push({
            session: row.session, timestamp: row.timestamp, model: row.model,
            usage: {
              input_tokens: row.usage.input_tokens, cache_read_tokens: row.usage.cache_read_tokens,
              output_tokens: row.usage.output_tokens, thinking_tokens: row.usage.thinking_tokens,
            },
          })
          else rows.push({
            created_at: row.created_at, step_index: row.step_index, model: row.model,
            input_tokens: row.input_tokens, cache_read_tokens: row.cache_read_tokens,
            output_tokens: row.output_tokens, thinking_tokens: row.thinking_tokens,
          })
        } else if (provider === 'dsh') {
          const { turn, step, usage, header, agentModel, stream } = row.data ?? {}
          const chunk = Array.isArray(stream) ? stream.findLast(part => part.chunk?.type === 'usage')?.chunk : null
          rows.push({ type: row.type, time: row.time, seq: row.seq, id: row.id, isSeeded: row.isSeeded,
            data: { turn, step, usage: usage ?? chunk?.usage, agentModel, header: { config: { model: header?.config?.model } } } })
        }
      } catch { malformed++ }
    }
  } catch (error) {
    if (file === input || error.code !== 'Z_BUF_ERROR') throw error
    malformed++
  } finally {
    file.destroy()
    input.destroy()
  }
  return { records: usageRecords(provider, rows, path, priceClaude), malformed }
}

const invalidWindow = () => Object.assign(Error('Choose a valid usage period of up to 90 days.'), { usageReason: 'invalidWindow' })

export function usageSummaryReader({
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  dshHome = process.env.DSH_HOME || join(homedir(), '.dsh'),
  antigravityHome = process.env.ANTIGRAVITY_HOME || join(homedir(), '.gemini/antigravity'),
  antigravityState,
  // Distinguishes Macs that share a hostname and username, so the phone does not
  // treat one machine's usage as a duplicate source of the other.
  machineId = '',
  priceClaude = !process.env.ANTHROPIC_BASE_URL && !process.env.CLAUDE_CODE_USE_BEDROCK &&
    !process.env.CLAUDE_CODE_USE_VERTEX && !process.env.CLAUDE_CODE_USE_FOUNDRY,
} = {}) {
  const locations = {
    codex: [[join(codexHome, 'sessions'), '**/rollout-*.jsonl'], [join(codexHome, 'archived_sessions'), 'rollout-*.jsonl']],
    claude: [[join(claudeHome, 'projects'), '**/*.jsonl']],
    dsh: [[join(dshHome, 'sessions'), '**/session.v4.jsonl.zstd']],
    antigravity: [
      [join(antigravityHome, 'brain'), '*/.system_generated/logs/transcript.jsonl'],
      ...(antigravityState ? [[join(antigravityState, 'antigravity'), 'usage.jsonl']] : []),
    ],
  }
  const recent = new Map()
  const fileCache = new Map()
  async function scan(input, format) {
    const start = Date.now()
    const claudePricing = priceClaude && await claudeSettingsEnv(claudeHome).then(env =>
      (!env.ANTHROPIC_BASE_URL || env.ANTHROPIC_BASE_URL === 'https://api.anthropic.com') &&
        !env.CLAUDE_CODE_USE_BEDROCK && !env.CLAUDE_CODE_USE_VERTEX && !env.CLAUDE_CODE_USE_FOUNDRY,
      () => false,
    )
    const sources = [], buckets = []
    const sinceTime = input.sinceTime ? Date.parse(input.sinceTime) : -Infinity
    const untilTime = input.untilTime ? Date.parse(input.untilTime) : Infinity
    const minModified = Date.parse(input.sinceDay) - dayMs * 2
    const matches = (rules, provider, model) => rules?.some(rule => rule.model === model && (!rule.provider || rule.provider === provider))
    await Promise.all(Object.entries(locations).map(async ([provider, folders]) => {
      const fingerprint = { hostId: hostname(), provider, resolvedHomePath: digest(folders[0][0]), volumeId: machineId }
      const source = { fingerprint, status: 'missing', scannedFiles: 0, skippedFiles: 0, malformedRecords: 0, distinctSessions: 0, message: null }
      const records = new Map()
      let available = false, failed = false
      for (const [folder, pattern] of folders) {
        try {
          if (!(await stat(folder)).isDirectory()) continue
          available = true
          const paths = []
          for await (const relative of glob(pattern, { cwd: folder })) paths.push(join(folder, relative))
          const concurrency = 12
          let cursor = 0
          await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, async () => {
            while (cursor < paths.length) {
              const path = paths[cursor++]
              try {
                const info = await stat(path)
                if (!info.isFile() || info.mtimeMs < minModified) continue
                const version = `${info.ino}:${info.mtimeMs}:${info.size}:${provider === 'claude' && claudePricing}`
                let entry = fileCache.get(path)
                if (entry?.version === version) {
                  entry.at = Date.now()
                  fileCache.delete(path)
                  fileCache.set(path, entry)
                } else {
                  entry = { version, at: Date.now(), answer: readRecords(provider, path, claudePricing) }
                  fileCache.set(path, entry)
                  for (const [cachedPath, cached] of fileCache) {
                    if (fileCache.size <= 4096 && Date.now() - cached.at < 10 * 60_000) break
                    fileCache.delete(cachedPath)
                  }
                }
                let result
                try { result = await entry.answer }
                catch (error) {
                  if (fileCache.get(path) === entry) fileCache.delete(path)
                  throw error
                }
                source.scannedFiles++
                source.malformedRecords += result.malformed
                for (const [id, record] of result.records) {
                  if (record.at >= minModified && (!records.has(id) || total(records.get(id).tokens) < total(record.tokens))) {
                    records.set(id, record)
                  }
                }
              } catch { source.skippedFiles++ }
            }
          }))
        } catch (error) {
          if (error.code !== 'ENOENT') failed = true
        }
      }
      const groups = new Map(), sessions = new Set()
      for (const record of records.values()) {
        if (!Number.isFinite(record.at) || Math.abs(record.at) > 8.64e15) continue
        if (record.at < sinceTime || record.at > untilTime) continue
        let year = '', month = '', dayPart = '', minute = '0'
        for (const part of format.formatToParts(record.at)) {
          if (part.type === 'year') year = part.value
          else if (part.type === 'month') month = part.value
          else if (part.type === 'day') dayPart = part.value
          else if (part.type === 'minute') minute = part.value
        }
        const day = `${year}-${month}-${dayPart}`
        if (day < input.sinceDay || day > input.untilDay) continue
        if (input.modelFilter?.include && !matches(input.modelFilter.include, provider, record.model) ||
          matches(input.modelFilter?.exclude, provider, record.model)) continue
        const hourStart = input.resolution === 'hour'
          ? new Date(record.at - Number(minute) * 60000 - (record.at % 60000)).toISOString()
          : undefined
        const key = `${day}\0${hourStart ?? ''}\0${record.model}\0${record.costUsd !== undefined}`
        let group = groups.get(key)
        if (!group) {
          group = { day, ...(hourStart ? { hourStart } : {}), provider, model: record.model,
            totals: emptyTotals(), costUsd: 0, cacheSavingsUsd: 0, costSource: record.costUsd === undefined ? 'unpriced' : 'modelPriced',
            records: 0, unpricedRecords: 0, unpricedTokens: 0, sessions: new Set() }
          groups.set(key, group)
        }
        for (const field of fields) group.totals[field] += record.tokens[field]
        group.records++
        group.sessions.add(record.session)
        sessions.add(record.session)
        if (record.costUsd === undefined) {
          group.unpricedRecords++
          group.unpricedTokens += total(record.tokens)
        } else group.costUsd += record.costUsd
      }
      for (const group of groups.values()) buckets.push({ ...group, sessions: group.sessions.size })
      source.distinctSessions = sessions.size
      source.status = failed || source.skippedFiles || source.malformedRecords
        ? (source.scannedFiles ? 'partial' : 'failed') : available ? 'ok' : 'missing'
      sources.push(source)
    }))
    const knownModels = new Set(buckets.filter(bucket => bucket.costSource === 'modelPriced').map(bucket => bucket.model)).size
    return { contractVersion: 6, readAt: new Date().toISOString(), timeZone: input.timeZone,
      sinceDay: input.sinceDay, untilDay: input.untilDay, buckets, sources,
      pricing: { status: knownModels ? 'cached' : 'unavailable', source: 'Anthropic standard API rates', fetchedAt: null, knownModels },
      scanDurationMs: Date.now() - start, ...(input.modelFilter ? { modelFilter: input.modelFilter } : {}) }
  }
  return (input) => {
    if (!input || typeof input !== "object") throw invalidWindow()
    const validRules = rules => rules === undefined || (Array.isArray(rules) && rules.length <= 250 &&
      rules.every(rule => rule && typeof rule.model === 'string' && (rule.provider === undefined || typeof rule.provider === 'string')))
    const modelFilter = input.modelFilter
    if (modelFilter !== undefined && (!modelFilter || typeof modelFilter !== 'object' ||
      !validRules(modelFilter.include) || !validRules(modelFilter.exclude))) throw invalidWindow()
    if (!validDay(input.sinceDay) || !validDay(input.untilDay) || input.untilDay < input.sinceDay ||
      Date.parse(input.untilDay) - Date.parse(input.sinceDay) >= 90 * dayMs || typeof input.timeZone !== 'string' ||
      (input.resolution !== undefined && !['day', 'hour'].includes(input.resolution)) ||
      [input.sinceTime, input.untilTime].some(value => value !== undefined && !Number.isFinite(Date.parse(value)))) throw invalidWindow()
    let format
    try {
      format = new Intl.DateTimeFormat('en-CA', { timeZone: input.timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit', minute: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    } catch { throw invalidWindow() }
    const { sinceDay, untilDay, timeZone, resolution = "day", sinceTime, untilTime } = input
    const key = JSON.stringify({ sinceDay, untilDay, timeZone, resolution, sinceTime, untilTime, modelFilter })
    const old = recent.get(key)
    if (old && (!old.complete || (!input.awaitRefresh && Date.now() - old.complete < 60000))) return old.promise
    const entry = { complete: 0, promise: scan(input, format).then(result => {
      entry.complete = Date.now()
      return result
    }, error => {
      if (recent.get(key) === entry) recent.delete(key)
      throw error
    }) }
    recent.set(key, entry)
    if (recent.size > 16) recent.delete(recent.keys().next().value)
    return entry.promise
  }
}
