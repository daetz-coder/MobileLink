const assert = require('node:assert/strict')
const { appendFile, mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises')
const { hostname, tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { DatabaseSync } = require('node:sqlite')
const { zstdCompressSync } = require('node:zlib')

// Pricing defaults depend on the caller's shell; keep this suite hermetic.
for (const name of ['ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) {
  delete process.env[name]
}

test('usage groups three engines in local time and counts retries, cache traffic and deduplicated history', async t => {
  const { usageSummaryReader } = await import('../bridge/usage-history.mjs')
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-usage-test-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const homes = Object.fromEntries(['codex', 'claude', 'antigravity'].map(provider => [provider + 'Home', join(root, provider)]))
  async function transcript(file, entries) {
    const path = join(root, file)
    await mkdir(join(path, '..'), { recursive: true })
    const jsonl = entries.map(value => JSON.stringify(value)).join('\n') + '\n'
    await writeFile(path, file.endsWith('.zstd') ? zstdCompressSync(jsonl) : jsonl)
  }
  const timestamp = '2026-12-01T18:00:00Z'
  const codex = { type: 'token_count', info: {
    last_token_usage: { input_tokens: 12, cached_input_tokens: 5, output_tokens: 7, reasoning_output_tokens: 4 },
    total_token_usage: { input_tokens: 20, cached_input_tokens: 5, output_tokens: 10 },
  } }
  const codexRecords = [
    { type: 'turn_context', payload: { model: 'gpt-fixture' } },
    { type: 'event_msg', timestamp, payload: codex },
    { type: 'event_msg', timestamp: '2026-12-01T18:01:00Z', payload: codex },
  ]
  await transcript('codex/sessions/rollout-one.jsonl', codexRecords)
  await transcript('codex/archived_sessions/rollout-fork.jsonl.zstd', codexRecords)
  await transcript('claude/projects/project/main.jsonl', [1, 3].map(output => ({
    type: 'assistant', timestamp, sessionId: 'session', message: { id: 'msg_one', model: 'claude-sonnet-4-6',
      usage: { input_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: output } },
  })))
  const read = usageSummaryReader(homes)
  const result = await read({ sinceDay: '2026-12-02', untilDay: '2026-12-02', timeZone: 'Asia/Shanghai', resolution: 'hour' })
  assert.equal(result.sources.filter(source => source.fingerprint.provider !== 'antigravity').every(source => source.status === 'ok' && source.distinctSessions === 1), true)
  // The antigravity home is absent in this fixture; it must report missing, not pass silently.
  assert.equal(result.sources.find(source => source.fingerprint.provider === 'antigravity').status, 'missing')
  const reports = Object.fromEntries(result.buckets.map(row => [row.provider, row]))
  assert.deepEqual(reports.codex.totals, { uncachedInputTokens: 7, cachedInputTokens: 5, cacheCreationTokens: 0, outputTokens: 7, reasoningTokens: 4 })
  assert.equal(reports.codex.records, 1)
  assert.equal(result.sources.find(source => source.fingerprint.provider === 'codex').scannedFiles, 2)
  assert.equal(reports.codex.unpricedTokens, 19)
  assert.equal(reports.claude.records, 1)
  assert.equal(reports.claude.totals.outputTokens, 3)
  assert.equal(reports.claude.costSource, 'modelPriced')
  assert.ok(Math.abs(reports.claude.costUsd - 0.0000774) < 1e-10)
  await writeFile(join(homes.claudeHome, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721' },
  }))
  const routed = await read({
    sinceDay: result.sinceDay, untilDay: result.untilDay, timeZone: result.timeZone,
    resolution: 'hour', awaitRefresh: true,
  })
  const routedClaude = routed.buckets.find(row => row.provider === 'claude')
  assert.equal(routedClaude.costSource, 'unpriced')
  assert.deepEqual(routedClaude.totals, reports.claude.totals)
  const filtered = await read({ ...result, modelFilter: { include: [{ provider: 'claude', model: 'claude-sonnet-4-6' }] } })
  assert.deepEqual(filtered.buckets.map(row => row.provider), ['claude'])
  assert.throws(() => read({ ...result, sinceDay: '2026-02-30' }), { usageReason: 'invalidWindow' })
})

test('account quota preserves real resets, clamps percentages, and treats absent Claude meters as unavailable', async t => {
  const { claudeLimits, codexLimits, usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const reset = 1796234400
  const found = codexLimits({
    rateLimits: { primary: { usedPercent: 1 } },
    rateLimitsByLimitId: { codex: { primary: { usedPercent: 121, resetsAt: reset, windowDurationMins: 300 }, secondary: null } },
  })
  assert.deepEqual(found, [{ id: 'codex:primary', kind: 'session', label: '5h', usedPercent: 100,
    resetsAt: new Date(reset * 1000).toISOString(), windowDurationMins: 300 }])
  assert.equal(claudeLimits(null), null)
  assert.deepEqual(claudeLimits({ rate_limits: { limits: [] } }), [])
  assert.equal(claudeLimits({ rate_limits: { limits: [{ kind: 'weekly_scoped', percent: 41, scope: { model: { display_name: 'Sonnet' } } }] } })[0].label, 'Sonnet · 7d')
  let probes = 0
  const reader = usageAccountReader({ claude: { usageReport: async () => null }, openDesktop: () => ({
    async call() { probes++; throw Error('offline') }, close() {},
  }) })
  const [first, other] = await Promise.all([reader.refresh(), reader.refresh()])
  assert.equal(first, other)
  assert.equal(first.codex.unavailable.reason, 'probeFailed')
  assert.equal(first.claudeAgent.externalUsage.url, 'https://claude.ai/settings/usage')
  assert.equal(probes, 1)
})

test('Codex combines partial quota responses and retries a failed probe on manual refresh', async () => {
  const { usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  let calls = 0
  const reader = usageAccountReader({ openDesktop: () => ({
    async call() {
      if (++calls === 1) throw Error('temporary failure')
      return {
        rateLimits: { secondary: { usedPercent: 7, windowDurationMins: 10080 } },
        rateLimitsByLimitId: { codex: { primary: { usedPercent: 55, windowDurationMins: 300 } } },
      }
    },
    close() {},
  }) })
  assert.equal((await reader.refresh()).codex.unavailable.reason, 'probeFailed')
  const updates = []
  const recovered = await reader.refresh({ force: true, onUpdate: () => updates.push(reader.cached().codex) })
  assert.deepEqual(recovered.codex.windows.map(w => [w.kind, w.usedPercent]), [['session', 55], ['weekly', 7]])
  assert.equal(updates[0], recovered.codex)
})

test('Claude uses the active CC Switch route for OpenCode Go quota', async t => {
  const { claudeGoCredential, usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-ccswitch-go-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, 'settings.json'), JSON.stringify({
    env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:15721', ANTHROPIC_AUTH_TOKEN: 'PROXY_MANAGED' },
  }))
  await writeFile(join(root, 'live-state.json'), JSON.stringify({
    apps: { claude: { mode: 'proxy', proxy_route: 'active-go' } },
  }))
  const db = new DatabaseSync(join(root, 'cc-switch.db'))
  db.exec(`
    CREATE TABLE proxy_config (app_type TEXT, enabled INTEGER, proxy_enabled INTEGER, listen_port INTEGER);
    CREATE TABLE providers (app_type TEXT, id TEXT, settings_config TEXT);
    INSERT INTO proxy_config VALUES ('claude', 1, 1, 15721);
  `)
  const insert = db.prepare("INSERT INTO providers VALUES ('claude', ?, ?)")
  insert.run('other-route', JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_API_KEY: 'anthropic-fixture' } }))
  insert.run('active-go', JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://opencode.ai/zen/go', ANTHROPIC_API_KEY: 'shared-go-fixture' } }))
  db.close()
  const goCredential = () => claudeGoCredential(root, root)
  const fakeFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage')
    assert.equal(options.headers.Authorization, 'Bearer shared-go-fixture')
    return Response.json({ usage: { rolling: { percent: 35, resetsAt: '2026-12-03T00:00:00Z' } } })
  })
  const reader = usageAccountReader({
    claude: { goCredential, usageReport: () => assert.fail('native Claude usage should not be called') },
    openDesktop: () => ({ async call() { return {} }, close() {} }),
  })
  const accounts = await reader.refresh()
  assert.equal(accounts.claudeAgent.externalUsage.label, 'OpenCode Go')
  assert.equal(accounts.claudeAgent.windows.length, 1)
  assert.equal(accounts.claudeAgent.windows[0].usedPercent, 35)
  assert.equal(accounts.claudeAgent.windows[0].providerIds, undefined)
  assert.equal(fakeFetch.mock.callCount(), 1)
  assert.equal(JSON.stringify(accounts).includes('shared-go-fixture'), false)
  await writeFile(join(root, 'live-state.json'), JSON.stringify({
    apps: { claude: { mode: 'proxy', proxy_route: 'other-route' } },
  }))
  assert.equal(await goCredential(), undefined)
})

test('antigravity quota windows map remaining fractions and reset times', async () => {
  const { antigravityLimits, usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const windows = antigravityLimits({
    command: {
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.54, reset_time: '2026-12-11T03:05:06Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.95, reset_time: '2026-12-05T14:04:39Z' },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              { id: '3p-5h', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
              { id: '3p-5h-disabled', window: '5h', disabled: true, remaining_fraction: 1 },
              { id: '3p-5h-unknown', window: '5h', remaining_fraction: null },
              { id: '3p-5h-blank', window: '5h', remaining_fraction: '' },
            ],
          },
        ],
      },
    },
  })
  assert.equal(windows.length, 3)
  assert.equal(windows[0].kind, 'weekly')
  assert.equal(windows[0].label, 'Gemini Models · 7d')
  assert.equal(Math.round(windows[0].usedPercent), 46)
  assert.equal(windows[0].resetsAt, '2026-12-11T03:05:06.000Z')
  assert.equal(windows[1].kind, 'session')
  assert.equal(windows[1].label, 'Gemini Models · 5h')
  assert.equal(windows[2].usedPercent, 0)
  assert.equal(windows[2].resetsAt, undefined)

  const reader = usageAccountReader({
    openDesktop: () => ({ async call() { return {} }, close() {} }),
    antigravity: {
      usageReport: async () => ({
        command: { data: { groups: [{ name: 'Gemini Models', buckets: [{ id: 'g', window: '5h', remaining_fraction: 0.8 }] }] } },
      }),
    },
  })
  const accounts = await reader.refresh()
  assert.equal(Math.round(accounts.antigravity.windows[0].usedPercent), 20)
})

test('geminiLimits maps session, weekly, reset times and clear probeFailed message when unavailable', async () => {
  const { geminiLimits, usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const windows = geminiLimits({
    usage: {
      session: 18,
      weekly: 21,
      sessionResetsAt: '2026-12-14T14:55:00Z',
      weeklyResetsAt: '2026-12-18T05:55:00Z',
    },
  })
  assert.equal(windows.length, 2)
  assert.equal(windows[0].id, 'gemini:session')
  assert.equal(windows[0].usedPercent, 18)
  assert.equal(windows[0].resetsAt, '2026-12-14T14:55:00.000Z')
  assert.equal(windows[1].id, 'gemini:weekly')
  assert.equal(windows[1].usedPercent, 21)
  assert.equal(windows[1].resetsAt, '2026-12-18T05:55:00.000Z')

  const reader = usageAccountReader({
    openDesktop: () => ({ async call() { return {} }, close() {} }),
    gemini: { usageReport: async () => ({ usage: {} }) },
  })
  const accounts = await reader.refresh()
  assert.deepEqual(accounts.gemini.windows, [])
  assert.equal(accounts.gemini.unavailable.reason, 'probeFailed')
  assert.match(accounts.gemini.unavailable.message, /Gemini Desktop/)
})

test('antigravity usage history reads native brain transcript.jsonl files and deduplicates by step_index', async t => {
  const { usageSummaryReader } = await import('../bridge/usage-history.mjs')
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-agy-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const homes = Object.fromEntries(['codex', 'claude', 'antigravity'].map(provider => [provider + 'Home', join(root, provider)]))
  const transcriptPath = join(homes.antigravityHome, 'brain', 'conv-123', '.system_generated', 'logs', 'transcript.jsonl')
  await mkdir(join(transcriptPath, '..'), { recursive: true })
  await writeFile(transcriptPath, [
    { step_index: 1, type: 'USER_INPUT', created_at: '2026-12-07T02:00:00Z' },
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T02:05:00Z', model: 'gemini-4-hydrogen-medium',
      input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 150 },
    // Duplicate step_index with updated counts should replace rather than double-count.
    { step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T02:05:05Z', model: 'gemini-4-hydrogen-medium',
      input_tokens: 1200, cache_read_tokens: 2000, output_tokens: 200 },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')

  const read = usageSummaryReader(homes)
  const result = await read({ sinceDay: '2026-12-07', untilDay: '2026-12-07', timeZone: 'Asia/Shanghai', resolution: 'day' })
  const agyBucket = result.buckets.find(row => row.provider === 'antigravity')
  assert.ok(agyBucket)
  assert.equal(agyBucket.records, 1)
  assert.equal(agyBucket.model, 'gemini-4-hydrogen-medium')
  assert.deepEqual(agyBucket.totals, {
    uncachedInputTokens: 1200,
    cachedInputTokens: 2000,
    cacheCreationTokens: 0,
    outputTokens: 200,
    reasoningTokens: 0,
  })
  const agySource = result.sources.find(source => source.fingerprint.provider === 'antigravity')
  assert.equal(agySource.distinctSessions, 1)

  const state = join(root, 'bridge')
  const bridgeLog = join(state, 'antigravity', 'usage.jsonl')
  await mkdir(join(bridgeLog, '..'), { recursive: true })
  await writeFile(bridgeLog, [
    { session: 'conv-123', timestamp: '2026-12-07T02:05:08Z', model: 'hydrogen',
      usage: { input_tokens: 1200, cache_read_tokens: 2000, output_tokens: 200 } },
    { session: 'conv-not-in-native-history', timestamp: '2026-12-07T03:00:00Z', model: 'neon',
      usage: { input_tokens: 400, output_tokens: 40 } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n')
  // The IDE can persist a step after the bridge writes its turn summary.
  // Deduplication uses the recorded event time even when the file was written later.
  await appendFile(transcriptPath, JSON.stringify({
    step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-07T02:05:05Z', model: 'gemini-4-hydrogen-medium',
    input_tokens: 1200, cache_read_tokens: 2000, output_tokens: 200,
  }) + '\n')
  const merged = await usageSummaryReader({ ...homes, antigravityState: state })({
    sinceDay: '2026-12-07', untilDay: '2026-12-07', timeZone: 'Asia/Shanghai',
  })
  assert.deepEqual(merged.buckets.filter(row => row.provider === 'antigravity').map(row => row.model).sort(),
    ['gemini-4-hydrogen-medium', 'neon'])
})

test('usage fingerprints carry a machine id so same-named Macs stay separate sources', async t => {
  const { usageSummaryReader } = await import('../bridge/usage-history.mjs')
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-usage-machine-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const homes = Object.fromEntries(['codex', 'claude', 'antigravity'].map(provider => [provider + 'Home', join(root, provider)]))
  const read = usageSummaryReader({ ...homes, machineId: 'mac-two' })
  const result = await read({ sinceDay: '2026-12-02', untilDay: '2026-12-02', timeZone: 'UTC' })
  assert.equal(result.sources.length, 3)
  assert.equal(result.sources.every(source => source.fingerprint.volumeId === 'mac-two'), true)
  assert.equal(result.sources.every(source => source.fingerprint.hostId === hostname()), true)
})

test('concurrent usage refresh callers share probes and receive updates', async () => {
  const { usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const answer = Promise.withResolvers()
  let reads = 0
  const reader = usageAccountReader({
    openDesktop: () => ({ call: () => { reads++; return answer.promise }, close() {} }),
  })
  const notifications = []
  const firstListener = () => notifications.push('first')
  const first = reader.refresh({ onUpdate: firstListener })
  assert.equal(reader.refresh({ onUpdate: firstListener }), first)
  assert.equal(reader.refresh({ onUpdate: () => notifications.push('second') }), first)
  answer.resolve({})
  await first
  assert.equal(reads, 1)
  assert.deepEqual(notifications, ['first', 'second'])
})

test('refreshing one account finishes independently and keeps the last real reading on failure', async t => {
  const { usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T05:00:00Z') })
  const slow = Promise.withResolvers()
  let codexReads = 0, agyReads = 0, offline = false
  const reader = usageAccountReader({
    openDesktop: () => ({
      async call() {
        codexReads++
        if (offline) throw Error('offline')
        return { rateLimits: { primary: { usedPercent: 21, windowDurationMins: 300 } } }
      },
      close() {},
    }),
    antigravity: { usageReport() { agyReads++; return slow.promise } },
  })
  const all = reader.refresh()
  const codex = () => reader.refresh({ instanceId: 'codex', force: true })
  const first = (await codex()).codex
  assert.equal(codexReads, 1)
  t.mock.timers.tick(10_000)
  offline = true
  const failure = (await codex()).codex
  assert.equal(failure.checkedAt, first.checkedAt)
  assert.deepEqual(failure.windows, first.windows)
  assert.equal(failure.unavailable.reason, 'probeFailed')
  offline = false
  t.mock.timers.tick(5_000)
  const recovered = await reader.refresh({ instanceId: 'codex' })
  assert.equal(recovered.codex.unavailable, undefined)
  assert.notEqual(recovered.codex.checkedAt, first.checkedAt)
  assert.equal(agyReads, 1)
  slow.resolve(null)
  await all
  await assert.rejects(reader.refresh({ instanceId: 'not-installed' }), /Unknown/)
})

test('manual Gemini refresh bypasses cache, reports stale data and recovers without cooldown', async t => {
  const { loadGeminiConversations } = await import('../bridge/gemini-conversations.mjs')
  const { usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'mobilelink-usage-'))
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-26T05:00:00Z') })
  let live = 20, web = false, calls = 0
  const engine = await loadGeminiConversations(dir, {
    async run(command, input) {
      calls++
      if (command !== 'usage' || !input.active || !live) throw Error('locked')
      return { usage: { session: live } }
    },
    web: { connected: () => web, usage: async () => ({ usage: { session: 42 } }) },
  })
  t.after(async () => { await engine.close(); await rm(dir, { recursive: true, force: true }) })
  const reader = usageAccountReader({ gemini: engine, openDesktop: () => assert.fail('unexpected Codex probe') })
  const read = async () => (await reader.refresh({ instanceId: 'gemini', force: true })).gemini
  assert.equal((await read()).windows[0].usedPercent, 20)
  t.mock.timers.tick(1000)
  live = 25
  const latest = await read()
  assert.equal(latest.windows[0].usedPercent, 25)
  t.mock.timers.tick(600000)
  live = null
  const stale = await read()
  assert.equal(stale.checkedAt, latest.checkedAt)
  assert.equal(stale.unavailable.reason, 'probeFailed')
  web = true
  assert.equal((await read()).windows[0].usedPercent, 42)
  live = 50
  assert.equal((await read()).windows[0].usedPercent, 50)
  assert.equal(calls, 5)
})

test('Gemini web usage reads only labelled percentages and rolls over midnight and New Year', async () => {
  const { parseGeminiUsageRows } = await import('../bridge/gemini-web.mjs')
  const now = new Date(2026, 11, 31, 23, 45)
  assert.deepEqual(parseGeminiUsageRows({
    session: '已使用 0% 重置时间：01:20',
    weekly: '重置时间：1月1日13:55 已使用 22.5%',
  }, now), {
    session: 0, weekly: 22.5,
    sessionResetsAt: new Date(2027, 0, 1, 1, 20).toISOString(),
    weeklyResetsAt: new Date(2027, 0, 1, 13, 55).toISOString(),
  })
  assert.deepEqual(parseGeminiUsageRows({ session: '99% left', weekly: '已使用 101%' }), {})
})
