const { test } = require('node:test')
const assert = require('node:assert/strict')

test('FRP discovery publishes only a bare HTTPS origin and its trust mode', async () => {
  const { harnessEntry } = await import('../bridge/harness.mjs')
  const settings = { publicOrigin: 'https://192.0.2.1', token: 'private', entryTls: 'self-signed' }
  assert.deepEqual(harnessEntry(settings), { origin: 'https://192.0.2.1:33080', privateCA: true })
  assert.equal(harnessEntry({ ...settings, publicPort: 443 }).origin, settings.publicOrigin)
  assert.deepEqual(harnessEntry({ publicOrigin: 'https://example.org:8443' }),
    { origin: 'https://example.org:8443', privateCA: false })
  for (const publicOrigin of ['http://example.org', 'https://secret@example.org', 'https://example.org/pair']) {
    assert.throws(() => harnessEntry({ publicOrigin }))
  }
  assert.throws(() => harnessEntry({ ...settings, publicPort: 65536 }))
})

test('discovery follows the selected FRP provider and its enabled flag', async t => {
  const { discoverHarness } = await import('../bridge/harness.mjs')
  const fs = require('node:fs/promises')
  const { tmpdir } = require('node:os')
  const { join } = require('node:path')
  const home = await fs.mkdtemp(join(tmpdir(), 'harness-discovery-'))
  t.after(() => fs.rm(home, { recursive: true, force: true }))
  const remote = join(home, 'mobile-access', 'remote')
  const put = (file, value) => fs.writeFile(join(remote, file), JSON.stringify(value))
  assert.equal(await discoverHarness(home), null)
  await fs.mkdir(join(remote, 'frp', 'config'), { recursive: true })
  await put('provider.json', { provider: 'frp' })
  await put('frp/control.json', { enabled: false })
  assert.equal(await discoverHarness(home), null)
  await put('frp/control.json', { enabled: true })
  await put('frp/config/settings.json', { publicOrigin: 'https://example.org', token: 'private' })
  assert.deepEqual(await discoverHarness(home), { origin: 'https://example.org', privateCA: false })
  await put('provider.json', { provider: 'cloudflared' })
  assert.equal(await discoverHarness(home), null)
})
