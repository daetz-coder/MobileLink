const assert = require('node:assert/strict')
const { mkdtemp, mkdir, rm, writeFile } = require('node:fs/promises')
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
  const homes = Object.fromEntries(['codex', 'claude', 'dsh', 'antigravity'].map(provider => [provider + 'Home', join(root, provider)]))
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
  await transcript('codex/archived_sessions/rollout-fork.jsonl', codexRecords)
  await transcript('claude/projects/project/main.jsonl', [1, 3].map(output => ({
    type: 'assistant', timestamp, sessionId: 'session', message: { id: 'msg_one', model: 'claude-sonnet-4-6',
      usage: { input_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: output } },
  })))
  const time = Date.parse(timestamp)
  const dshPart = (type, seq, usage) => ({ type, seq, time, data: { turn: 1, step: 1, usage } })
  await transcript('dsh/sessions/project/branch/session.v4.jsonl.zstd', [
    { type: 'session', id: 'dsh', isSeeded: true },
    dshPart('assistant/message', 1, { inputTokens: 100 }),
    { type: 'session/end-seed' },
    { type: 'request/header', data: { header: { config: { model: 'deepseek-fixture' } } } },
    dshPart('assistant/attempt', 2, { inputTokens: 4, cacheReadTokens: 6 }),
    dshPart('llm/retry-started', 3),
    dshPart('assistant/attempt', 4, { inputTokens: 1 }),
    dshPart('assistant/message', 5, { inputTokens: 2, outputTokens: 3, cacheWriteTokens: 1 }),
    { type: 'assistant/message', seq: 6, time: 1e300, data: { turn: 1, step: 9, usage: { inputTokens: 9 } } },
  ])
  const read = usageSummaryReader(homes)
  const result = await read({ sinceDay: '2026-12-02', untilDay: '2026-12-02', timeZone: 'Asia/Shanghai', resolution: 'hour' })
  assert.equal(result.sources.filter(source => source.fingerprint.provider !== 'antigravity').every(source => source.status === 'ok' && source.distinctSessions === 1), true)
  // The antigravity home is absent in this fixture; it must report missing, not pass silently.
  assert.equal(result.sources.find(source => source.fingerprint.provider === 'antigravity').status, 'missing')
  const reports = Object.fromEntries(result.buckets.map(row => [row.provider, row]))
  assert.deepEqual(reports.codex.totals, { uncachedInputTokens: 7, cachedInputTokens: 5, cacheCreationTokens: 0, outputTokens: 7, reasoningTokens: 4 })
  assert.equal(reports.codex.records, 1)
  assert.equal(reports.codex.unpricedTokens, 19)
  assert.equal(reports.claude.records, 1)
  assert.equal(reports.claude.totals.outputTokens, 3)
  assert.equal(reports.claude.costSource, 'modelPriced')
  assert.ok(Math.abs(reports.claude.costUsd - 0.0000774) < 1e-10)
  assert.equal(reports.dsh.records, 2)
  assert.equal(reports.dsh.hourStart, timestamp.replace('Z', '.000Z'))
  assert.equal(reports.dsh.model, 'deepseek-fixture')
  assert.equal(reports.dsh.unpricedTokens, 16)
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
  const filtered = await read({ ...result, modelFilter: { include: [{ provider: 'dsh', model: 'deepseek-fixture' }] } })
  assert.deepEqual(filtered.buckets.map(row => row.provider), ['dsh'])
  assert.throws(() => read({ ...result, sinceDay: '2026-02-30' }), { usageReason: 'invalidWindow' })
})

test('account quota preserves real resets, clamps percentages, and treats absent Claude meters as unavailable', async t => {
  const dshHome = await mkdtemp(join(tmpdir(), 'mobilecodex-no-go-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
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
  const reader = usageAccountReader({ key: '', harness: true, dshHome, claude: { usageReport: async () => null }, openDesktop: () => ({
    async call() { probes++; throw Error('offline') }, close() {},
  }) })
  const [first, other] = await Promise.all([reader.refresh(), reader.refresh()])
  assert.equal(first, other)
  assert.equal(first.codex.unavailable.reason, 'probeFailed')
  assert.equal(first.claudeAgent.externalUsage.url, 'https://claude.ai/settings/usage')
  assert.equal(first.dsh.unavailable.reason, 'unsupported')
  assert.equal(probes, 1)
})

test('the DeepSeek balance stays on the authenticated bridge and normalizes provider currency values', async t => {
  const { usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const fakeFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/user/balance')
    assert.equal(options.headers.Authorization, 'Bearer fixture-key')
    return Response.json({ balance_infos: [
      { currency: 'CNY', total_balance: '12.34' },
      { currency: 'USD', total_balance: '0.00' },
      { currency: 'USD', total_balance: '' },
    ] })
  })
  const reader = usageAccountReader({ key: 'fixture-key', openDesktop: () => ({
    async call() { return {} }, close() {},
  }) })
  const answer = await reader.refresh()
  assert.deepEqual(answer.dsh.balances, [{ currency: 'CNY', amount: 12.34 }, { currency: 'USD', amount: 0 }])
  assert.equal(JSON.stringify(answer).includes('fixture-key'), false)
  assert.equal(fakeFetch.mock.callCount(), 1)
})


test('DSH OpenCode Go reads its stored Go key and exposes only its subscription quota windows', async t => {
  const { usageAccountReader } = await import('../bridge/usage-accounts.mjs')
  const dshHome = await mkdtemp(join(tmpdir(), 'mobilecodex-opencode-go-'))
  t.after(() => rm(dshHome, { recursive: true, force: true }))
  await writeFile(join(dshHome, '.credentials.yaml'),
    'version: 1\nrefs:\n  OPENCODE_GO_API_KEY: "saved-go-fixture"\n  UNRELATED_API_KEY: "another-key"\n',
    { mode: 0o600 })
  await writeFile(join(dshHome, '.env'), 'OPENCODE_GO_API_KEY=older-go-fixture\n', { mode: 0o600 })
  const resetsAt = '2026-12-03T00:00:00.000Z'
  const fakeFetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://opencode.ai/inference/go/v1/usage')
    assert.equal(options.headers.Authorization, 'Bearer saved-go-fixture')
    assert.equal(options.redirect, 'error')
    return Response.json({ usage: {
      rolling: { status: 'ok', percent: 0, resetsAt },
      weekly: { status: 'rate-limited', percent: 100, resetsAt },
      monthly: { status: 'ok', percent: 17, resetsAt },
    } })
  })
  const reader = usageAccountReader({ key: 'unused-deepseek-key', goKey: '', harness: true, dshHome, openDesktop: () => ({
    async call() { return {} }, close() {},
  }) })
  const { dsh } = await reader.refresh()
  assert.equal(dsh.externalUsage.label, 'OpenCode Go')
  assert.deepEqual(dsh.windows.map(w => [w.kind, w.usedPercent, w.resetsAt, w.providerIds]), [
    ['session', 0, resetsAt, ['opencode-go']],
    ['weekly', 100, resetsAt, ['opencode-go']],
    ['monthly', 17, resetsAt, ['opencode-go']],
  ])
  assert.equal(JSON.stringify(dsh).includes('saved-go-fixture'), false)
  assert.equal(fakeFetch.mock.callCount(), 1)
})


test('Claude uses the active CC Switch route and shares one actual Go probe with DSH', async t => {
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
    goKey: 'shared-go-fixture', harness: true,
    claude: { goCredential, usageReport: () => assert.fail('native Claude usage should not be called') },
    openDesktop: () => ({ async call() { return {} }, close() {} }),
  })
  const accounts = await reader.refresh()
  assert.equal(accounts.claudeAgent.sharedWith, 'dsh')
  assert.equal(accounts.claudeAgent.externalUsage.label, 'OpenCode Go')
  assert.equal(accounts.claudeAgent.windows.length, 1)
  assert.equal(accounts.claudeAgent.windows[0].usedPercent, 35)
  assert.equal(accounts.claudeAgent.windows[0].providerIds, undefined)
  assert.equal(accounts.dsh.windows[0].usedPercent, 35)
  assert.deepEqual(accounts.dsh.windows[0].providerIds, ['opencode-go'])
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

test('antigravity usage history reads native brain transcript.jsonl files and deduplicates by step_index', async t => {
  const { usageSummaryReader } = await import('../bridge/usage-history.mjs')
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-agy-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const homes = Object.fromEntries(['codex', 'claude', 'dsh', 'antigravity'].map(provider => [provider + 'Home', join(root, provider)]))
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
})

test('usage fingerprints carry a machine id so same-named Macs stay separate sources', async t => {
  const { usageSummaryReader } = await import('../bridge/usage-history.mjs')
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-usage-machine-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const homes = Object.fromEntries(['codex', 'claude', 'dsh', 'antigravity'].map(provider => [provider + 'Home', join(root, provider)]))
  const read = usageSummaryReader({ ...homes, machineId: 'mac-two' })
  const result = await read({ sinceDay: '2026-12-02', untilDay: '2026-12-02', timeZone: 'UTC' })
  assert.equal(result.sources.length, 4)
  assert.equal(result.sources.every(source => source.fingerprint.volumeId === 'mac-two'), true)
  assert.equal(result.sources.every(source => source.fingerprint.hostId === hostname()), true)
})
