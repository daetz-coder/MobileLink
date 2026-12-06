import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHarnessClient, harnessCredentialPath, harnessManagement, loadHarnessClient } from './harness-client.mjs'
import { resolveStateDir } from './state-dir.mjs'

const state = resolveStateDir().dir
const file = harnessCredentialPath(state)

try {
  const [action, desktopOrigin] = process.argv.slice(2)
  if (!['check', 'pair', 'revoke', 'status'].includes(action) || (action !== 'status' && !desktopOrigin))
    throw Error('Usage: node bridge/harness-setup.mjs status | (check|pair|revoke) http://127.0.0.1:<Harness port>')

  if (action === 'status') {
    const client = await loadHarnessClient(state)
    if (!client) throw Error('Harness bridge is not paired')
    console.log('Harness sessions:', (await client.list()).length)
  } else {
    const management = harnessManagement(desktopOrigin)
    if (action === 'revoke') {
      const { deviceId } = JSON.parse(await readFile(file, 'utf8'))
      await management.revoke(deviceId)
      await unlink(file)
      console.log('Harness bridge revoked')
    } else {
      if (action === 'pair' && await loadHarnessClient(state)) throw Error('Harness bridge is already paired')
      const ca = await readFile(join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'mobile-access', 'tls', 'ca.pem'), 'utf8')
      const credential = await management.pair(ca)
      let saved = false
      try {
        const sessions = await createHarnessClient(credential).list()
        if (action === 'pair') {
          await mkdir(state, { recursive: true, mode: 0o700 })
          await writeFile(file, JSON.stringify(credential), { mode: 0o600, flag: 'wx' })
          saved = true
        }
        console.log('Harness sessions:', sessions.length)
      } finally {
        if (!saved) await management.revoke(credential.deviceId)
      }
    }
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
