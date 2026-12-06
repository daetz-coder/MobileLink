const assert = require('node:assert/strict')
const { mkdtemp, mkdir, rm, symlink, writeFile } = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { test } = require('node:test')
const { Hono } = require('hono')

test('previews text only inside the authenticated conversation workspace', async (t) => {
  const { installThreadFilePreview } = await import('../bridge/thread-file-preview.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'mobilecodex-preview-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'workspace')
  await mkdir(root)
  const content = '# 中文\n\n```sh\necho test\n```\n'
  await Promise.all([
    writeFile(join(root, '使用 指南.md'), content),
    writeFile(join(root, 'empty.md'), ''),
    writeFile(join(root, 'data.bin'), Buffer.from([0, 255])),
    writeFile(join(root, 'big.txt'), 'a'.repeat(1024 * 1024 - 1) + '中'),
    writeFile(join(dir, 'outside.md'), 'outside'),
    symlink(join(dir, 'outside.md'), join(root, 'escape.md')),
    symlink(join(root, '使用 指南.md'), join(root, 'alias.md')),
    symlink(root, join(dir, 'worktree-alias')),
    mkdir(join(root, 'nested')),
    mkdir(join(root, '.git')),
    mkdir(join(dir, 'outside-dir')),
    symlink(join(root, 'nested'), join(root, 'nested-link')),
    symlink(join(root, '.git'), join(root, 'git-link')),
    symlink(join(dir, 'outside-dir'), join(root, 'outside-link')),
  ])
  const app = new Hono()
  app.use('/api/*', (c, next) => c.req.header('authorization') === 'Bearer owner' ? next() : c.body(null, 401))
  installThreadFilePreview(app, (id) => id === 'test-thread' ? join(dir, 'worktree-alias') : null)
  const get = (path, id = 'test-thread', auth = true) => app.request(
    `/api/mobilecodex/thread-file/${id}?${new URLSearchParams({ path })}`,
    { headers: auth ? { authorization: 'Bearer owner' } : {} },
  )
  for (const path of ['使用 指南.md', join(root, '使用 指南.md'), join(dir, 'worktree-alias', '使用 指南.md')]) {
    const response = await get(path)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { name: '使用 指南.md', text: content, truncated: false })
  }
  assert.equal((await (await get('alias.md')).json()).text, content)
  assert.deepEqual(await (await get('empty.md')).json(), { name: 'empty.md', text: '', truncated: false })
  const big = await (await get('big.txt')).json()
  assert.equal(big.truncated, true)
  assert.equal(big.text.length, 1024 * 1024 - 1)
  for (const [path, status] of [
    ['../outside.md', 403], ['escape.md', 403], [join(dir, 'outside.md'), 403],
    ['missing.md', 404], ['.', 404], ['data.bin', 415], ['a\0b', 400],
  ]) assert.equal((await get(path)).status, status, path)
  assert.equal((await get('empty.md', 'missing-thread')).status, 404)
  assert.equal((await get('empty.md', 'test-thread', false)).status, 401)
  const list = path => app.request('/api/mobilecodex/thread-files/test-thread?' + new URLSearchParams({ path }),
    { headers: { authorization: 'Bearer owner' } })
  const directory = await (await list('.')).json()
  assert.equal(directory.entries.some(row => row.name === '使用 指南.md'), true)
  assert.equal(directory.entries.some(row => row.name === 'escape.md'), false)
  assert.equal((await list('..')).status, 403)
  assert.equal((await list('nested-link')).status, 200)
  assert.equal((await list('git-link')).status, 403)
  assert.equal((await list('outside-link')).status, 403)
})
