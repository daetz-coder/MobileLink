import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

export function harnessEntry(settings) {
  const url = new URL(settings.publicOrigin)
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/') {
    throw Error('Invalid Harness origin')
  }
  const privateCA = settings.entryTls === 'self-signed'
  if (privateCA) {
    const port = settings.publicPort ?? 33080
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid Harness port')
    url.port = String(port)
  }
  return { origin: url.origin, privateCA }
}

export async function discoverHarness(dshHome) {
  const remote = join(dshHome, 'mobile-access', 'remote')
  const read = async path => JSON.parse(await readFile(join(remote, path), 'utf8'))
  try {
    const [provider, control] = await Promise.all([read('provider.json'), read('frp/control.json')])
    if (provider.provider !== 'frp' || !control.enabled)
      return null
    return harnessEntry(await read('frp/config/settings.json'))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
