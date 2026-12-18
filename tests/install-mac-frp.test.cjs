const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

test('Mac installer repairs only moved FRP configurations, once', { skip: process.platform !== 'darwin' }, t => {
  const home = mkdtempSync(join(tmpdir(), 'MobileLink test '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const legacy = join(home, '.mobilecodex/frp/client')
  const current = join(home, '.mobilelink/frp/client')
  const agents = join(home, 'Library/LaunchAgents')
  for (const dir of [legacy, current, agents]) mkdirSync(dir, { recursive: true })
  const label = 'com.mobilecodex.frpc'
  const plist = join(agents, label + '.plist')
  writeFileSync(plist, JSON.stringify({
    Label: label, WorkingDirectory: legacy, ProgramArguments: [join(home, 'frpc'), '-c', 'frpc.toml'],
  }))
  execFileSync('plutil', ['-convert', 'xml1', plist])
  copyFileSync(join(__dirname, '../tools/install-mac.sh'), join(home, 'install-mac.sh'))
  for (const file of ['bridge.mjs', 'gemini-mac-ax.swift']) writeFileSync(join(home, file), '')
  writeFileSync(join(home, 'launchctl'), '#!/bin/bash\necho "$@" >> "$HOME/calls"\n', { mode: 0o755 })
  writeFileSync(join(home, 'frpc'), '#!/bin/bash\n[[ "$*" == "verify -c frpc.toml" && -s frpc.toml ]]\n', { mode: 0o755 })
  function install() {
    execFileSync('bash', [join(home, 'install-mac.sh')], {
      env: { HOME: home, PATH: home + ':' + process.env.PATH }, stdio: 'pipe',
    })
    return execFileSync('plutil', ['-extract', 'WorkingDirectory', 'raw', plist], { encoding: 'utf8' }).trim()
  }
  writeFileSync(join(legacy, 'frpc.toml'), 'original')
  writeFileSync(join(current, 'frpc.toml'), 'new')
  assert.equal(install(), legacy)
  rmSync(join(legacy, 'frpc.toml'))
  writeFileSync(join(current, 'frpc.toml'), '')
  assert.equal(install(), legacy)
  writeFileSync(join(current, 'frpc.toml'), 'valid')
  assert.equal(install(), current)
  assert.equal(install(), current)
  const calls = readFileSync(join(home, 'calls'), 'utf8').split('\n').filter(line => line.includes(label))
  assert.deepEqual(calls.map(line => line.split(' ')[0]), ['print', 'bootout', 'bootstrap'])
})
