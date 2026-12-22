import { execFile } from 'node:child_process'
import { open, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv, promisify } from 'node:util'
import { parse } from 'yaml'

const exec = promisify(execFile)
const fiveHours = 300
const week = 10080
const checkedAt = () => new Date().toISOString()
const goUsageLink = { label: 'OpenCode Go', url: 'https://opencode.ai/console' }
const goReference = 'OPENCODE_GO_API_KEY'

function window(id, kind, label, used, reset, minutes) {
  if (!Number.isFinite(used)) return null
  const resetMs = typeof reset === 'number' ? reset * 1000 : Date.parse(reset)
  return { id, kind, label, usedPercent: Math.max(0, Math.min(used, 100)),
    ...(Number.isFinite(resetMs) && Math.abs(resetMs) <= 8.64e15 ? { resetsAt: new Date(resetMs).toISOString() } : {}),
    ...(Number.isSafeInteger(minutes) && minutes > 0 ? { windowDurationMins: minutes } : {}) }
}

export function codexLimits(response) {
  const entries = new Map(Object.entries(response?.rateLimitsByLimitId ?? {}))
  const base = response?.rateLimits
  const baseId = base?.limitId || 'codex'
  if (base && !entries.has(baseId)) entries.set(baseId, base)
  return [...entries].flatMap(([id, limit]) => ['primary', 'secondary'].flatMap(slot => {
    const item = Number.isFinite(limit?.[slot]?.usedPercent) ? limit[slot] : id === baseId ? base?.[slot] : null
    const minutes = item?.windowDurationMins
    const kind = minutes === fiveHours ? 'session' : minutes === week ? 'weekly' : 'other'
    const period = minutes === fiveHours ? '5h' : minutes === week ? '7d' :
      Number.isSafeInteger(minutes) && minutes > 0 ? `${minutes} min` : slot
    const name = limit?.limitName?.trim() || (id === 'codex' ? '' : id)
    const row = window(`${id}:${slot}`, kind, name ? `${name} · ${period}` : period, item?.usedPercent, item?.resetsAt, minutes)
    return row ? [row] : []
  }))
}

export function antigravityLimits(report) {
  const groups = report?.command?.data?.groups
  if (!Array.isArray(groups)) return null
  return groups.flatMap(group => (Array.isArray(group?.buckets) ? group.buckets : []).flatMap((bucket, index) => {
    if (bucket?.disabled) return []
    const rawFraction = bucket?.remaining_fraction
    // Null, empty string and other non-numbers mean the quota is unknown; treating
    // them as 0 would render the bucket as fully used.
    const remaining = typeof rawFraction === 'number'
      ? rawFraction
      : typeof rawFraction === 'string' && rawFraction.trim() ? Number(rawFraction) : NaN
    if (!Number.isFinite(remaining)) return []
    const used = (1 - Math.max(0, Math.min(remaining, 1))) * 100
    const kind = bucket.window === '5h' ? 'session' : bucket.window === 'weekly' ? 'weekly' : 'other'
    const period = bucket.window === '5h' ? '5h' : bucket.window === 'weekly' ? '7d' : (bucket.name || bucket.window || 'Usage')
    const label = group.name ? `${group.name} · ${period}` : period
    // Versions report "no reset" as 0, null, "" or the Unix epoch; all mean absent.
    const resetMs = typeof bucket.reset_time === 'number' ? bucket.reset_time * 1000 : Date.parse(bucket.reset_time)
    const reset = Number.isFinite(resetMs) && resetMs > 0 ? new Date(resetMs).toISOString() : undefined
    const minutes = bucket.window === '5h' ? fiveHours : bucket.window === 'weekly' ? week : undefined
    const entry = window(bucket.id || `${group.name || 'antigravity'}:${period}:${index}`, kind, label, used, reset, minutes)
    return entry ? [entry] : []
  }))
}

export function claudeLimits(report) {
  const rows = report?.rate_limits?.limits
  if (!Array.isArray(rows)) return null
  return rows.flatMap((row, index) => {
    const kind = row.group === 'session' || row.kind === 'session' ? 'session' :
      row.group === 'weekly' || row.kind?.startsWith('weekly') ? 'weekly' :
      row.group === 'monthly' ? 'monthly' : 'other'
    const name = [row.scope?.model?.display_name, row.scope?.surface?.display_name].filter(Boolean).join(' · ')
    const period = kind === 'session' ? '5h' : kind === 'weekly' ? '7d' : row.group || row.kind || 'Usage'
    const entry = window(`${row.kind || kind}:${index}`, kind, name ? `${name} · ${period}` : period,
      row.percent, row.resets_at, kind === 'session' ? fiveHours : kind === 'weekly' ? week : undefined)
    return entry ? [entry] : []
  })
}

export function geminiLimits(report) {
  const usage = report?.usage
  if (!usage || typeof usage !== 'object') return null
  const rows = [
    window('gemini:session', 'session', 'Current usage', usage.session, usage.sessionResetsAt, fiveHours),
    window('gemini:weekly', 'weekly', 'Weekly limit', usage.weekly, usage.weeklyResetsAt, week),
  ].filter(Boolean)
  return rows.length ? rows : null
}

export async function claudeUsageReport(binary, home) {
  const { stdout } = await exec(binary, ['-p', '/usage', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--permission-mode', 'dontAsk', '--tools', '', '--strict-mcp-config',
    '--setting-sources', 'user', '--settings', '{"disableAllHooks":true}'], {
    cwd: homedir(), env: { ...process.env, CLAUDE_CONFIG_DIR: home }, timeout: 10_000, maxBuffer: 2 * 1024 * 1024,
  })
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type === 'assistant' && event.usage_report) return event.usage_report
  }
  return null
}

async function readSettings(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw Error('Could not read provider settings')
  }
}

export async function claudeSettingsEnv(home) {
  return (await readSettings(join(home, 'settings.json'))).env ?? {}
}

function endpoint(value) {
  try { return value ? new URL(value) : null }
  catch { return null }
}

function isGoEndpoint(url) {
  return url?.origin === 'https://opencode.ai' &&
    /^\/(?:inference|zen)\/go(?:\/|$)/.test(url.pathname)
}

export async function claudeGoCredential(home, ccSwitchHome = join(homedir(), '.cc-switch')) {
  const env = await claudeSettingsEnv(home)
  const active = endpoint(env.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL)
  const keyFrom = values => {
    const key = values.ANTHROPIC_API_KEY || values.ANTHROPIC_AUTH_TOKEN
    return typeof key === 'string' ? key.trim() : undefined
  }
  if (isGoEndpoint(active)) return keyFrom({ ...process.env, ...env })
  if (!active || !['127.0.0.1', 'localhost', '[::1]'].includes(active.hostname) ||
    env.ANTHROPIC_AUTH_TOKEN !== 'PROXY_MANAGED') return undefined
  const state = (await readSettings(join(ccSwitchHome, 'live-state.json'))).apps?.claude
  if (state?.mode !== 'proxy' || typeof state.proxy_route !== 'string') return undefined
  const path = join(ccSwitchHome, 'cc-switch.db')
  const { DatabaseSync } = await import('node:sqlite')
  let db
  try {
    db = new DatabaseSync(path, { readOnly: true })
  } catch {
    return undefined
  }
  try {
    const proxy = db.prepare("SELECT enabled, proxy_enabled, listen_port FROM proxy_config WHERE app_type = 'claude'").get()
    if (!proxy?.enabled || !proxy.proxy_enabled || String(proxy.listen_port) !== active.port) return undefined
    const provider = db.prepare(
      "SELECT settings_config FROM providers WHERE app_type = 'claude' AND id = ?",
    ).get(state.proxy_route)
    const upstream = provider ? JSON.parse(provider.settings_config).env : null
    return isGoEndpoint(endpoint(upstream?.ANTHROPIC_BASE_URL)) ? keyFrom(upstream) : undefined
  } finally {
    db.close()
  }
}

async function readGoCredential(dshHome, configuredKey) {
  if (configuredKey?.trim()) return configuredKey.trim()
  const store = await open(join(dshHome, '.credentials.yaml'), 'r').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (store) {
    try {
      const info = await store.stat()
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 1024 * 1024) {
        throw Error('Could not read the private DSH credentials store')
      }
      const document = parse(await store.readFile('utf8'), { maxAliasCount: 0, prettyErrors: false })
      const saved = document?.version === 1 && document.refs?.[goReference]
      if (typeof saved === 'string' && saved.trim()) return saved.trim()
    } finally {
      await store.close()
    }
  }
  if (process.env[goReference]?.trim()) return process.env[goReference].trim()
  const env = await readFile(join(dshHome, '.env'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  return env ? parseEnv(env)[goReference]?.trim() : undefined
}

async function openCodeGoLimits(key, providerIds) {
  const unavailable = reason => ({ windows: [], unavailable: { reason }, externalUsage: goUsageLink })
  try {
    const response = await fetch('https://opencode.ai/inference/go/v1/usage', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    })
    if (response.status === 403) return unavailable('unsupported')
    if (!response.ok) return unavailable('probeFailed')
    const { usage } = await response.json()
    const windows = [
      window('go_rolling', 'session', '5h', usage?.rolling?.percent, usage?.rolling?.resetsAt, fiveHours),
      window('go_weekly', 'weekly', '7d', usage?.weekly?.percent, usage?.weekly?.resetsAt, week),
      window('go_monthly', 'monthly', 'Monthly', usage?.monthly?.percent, usage?.monthly?.resetsAt),
    ].filter(Boolean).map(item => providerIds ? { ...item, providerIds } : item)
    return windows.length ? { windows, externalUsage: goUsageLink } : unavailable('probeFailed')
  } catch {
    return unavailable('probeFailed')
  }
}

async function deepSeekBalance(key) {
  const response = await fetch('https://api.deepseek.com/user/balance', {
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw Error('Could not read DeepSeek balance')
  const balances = (await response.json()).balance_infos
  if (!Array.isArray(balances)) throw Error('Invalid DeepSeek balance')
  return balances.flatMap(row => {
    if (!/^[A-Z]{3}$/.test(row.currency) || row.total_balance === '' || row.total_balance == null) return []
    const amount = Number(row.total_balance)
    return Number.isFinite(amount) ? [{ currency: row.currency, amount }] : []
  })
}

export function usageAccountReader({
  openDesktop, claude, antigravity, gemini,
}) {
  let current = {}, updated = 0, pending
  const unavailable = reason => ({ checkedAt: checkedAt(), windows: [], unavailable: { reason } })
  return {
    cached: () => current,
    refresh({ force = false, onUpdate } = {}) {
      if (pending) return pending
      const ttl = current.codex?.unavailable?.reason === 'probeFailed' ? 5_000 : 60_000
      if (!force && Date.now() - updated < ttl) return Promise.resolve(current)
      async function read(instance, probe) {
        let limits
        try { limits = { ...await probe(), checkedAt: checkedAt() } }
        catch { limits = unavailable('probeFailed') }
        current = { ...current, [instance]: limits }
        onUpdate?.()
      }
      const goProbes = new Map()
      // One key answers for both providers; probe once and tag each caller's windows.
      const goLimits = (credential, providerIds) => {
        if (!goProbes.has(credential)) goProbes.set(credential, openCodeGoLimits(credential))
        return goProbes.get(credential).then(limits => providerIds
          ? { ...limits, windows: limits.windows.map(item => ({ ...item, providerIds })) }
          : limits)
      }
      pending = Promise.all([
        read('codex', async () => {
          const client = openDesktop()
          let timer
          try {
            const response = await Promise.race([
              client.call('account/rateLimits/read', {}, { timeoutMs: 8000 }),
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(Error('Codex usage timed out')), 8000)
                timer.unref?.()
              }),
            ])
            const windows = codexLimits(response)
            return windows.length ? { windows } : { windows, unavailable: { reason: 'unsupported' } }
          } finally {
            clearTimeout(timer)
            client.close()
          }
        }),
        ...(claude ? [read('claudeAgent', async () => {
          const credential = await claude.goCredential?.()
          if (credential) return goLimits(credential)
          const windows = claudeLimits(await claude.usageReport?.())
          return windows ? { windows } : { windows: [], unavailable: { reason: 'unsupported' },
            externalUsage: { label: 'Claude Code', url: 'https://claude.ai/settings/usage' } }
        })] : []),
        ...(antigravity ? [read('antigravity', async () => {
          const windows = antigravityLimits(await antigravity.usageReport?.())
          return windows ? { windows } : { windows: [], unavailable: { reason: 'unsupported' } }
        })] : []),
        ...(gemini ? [read('gemini', async () => {
          const windows = geminiLimits(await gemini.usageReport?.())
          return windows ? { windows } : {
            windows: [],
            unavailable: {
              reason: 'probeFailed',
              message: 'Could not read Gemini Desktop usage limits. Make sure Gemini is running on Mac and try refreshing.',
            },
          }
        })] : []),
      ]).then(() => {
        updated = Date.now()
        return current
      }).finally(() => { pending = null })
      return pending
    },
  }
}
