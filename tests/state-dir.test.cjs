const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdir, mkdtemp, rm } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

test('the state directory prefers the new name and falls back to the legacy one', async () => {
  const { resolveStateDir } = await import('../bridge/state-dir.mjs')
  const home = await mkdtemp(join(tmpdir(), 'mobilelink-state-'))
  try {
    assert.deepEqual(resolveStateDir(home, () => false), { dir: join(home, '.mobilelink'), legacy: false })
    await mkdir(join(home, '.mobilecodex'))
    assert.deepEqual(resolveStateDir(home), { dir: join(home, '.mobilecodex'), legacy: true })
    await mkdir(join(home, '.mobilelink'))
    assert.deepEqual(resolveStateDir(home), { dir: join(home, '.mobilelink'), legacy: false })
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test('the state directory honors the new environment variable before the legacy one', async () => {
  const { resolveStateDir, envValue } = await import('../bridge/state-dir.mjs')
  const legacy = process.env.MOBILECODEX_STATE
  const current = process.env.MOBILELINK_STATE
  try {
    delete process.env.MOBILELINK_STATE
    process.env.MOBILECODEX_STATE = '/legacy/state'
    assert.equal(envValue('STATE'), '/legacy/state')
    assert.deepEqual(resolveStateDir('/home/unused', () => false), { dir: '/legacy/state', legacy: false })
    process.env.MOBILELINK_STATE = '/current/state'
    assert.equal(envValue('STATE'), '/current/state')
    assert.deepEqual(resolveStateDir('/home/unused', () => false), { dir: '/current/state', legacy: false })
  } finally {
    if (legacy === undefined) delete process.env.MOBILECODEX_STATE
    else process.env.MOBILECODEX_STATE = legacy
    if (current === undefined) delete process.env.MOBILELINK_STATE
    else process.env.MOBILELINK_STATE = current
  }
})
