import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function envValue(name) {
  return process.env[`MOBILELINK_${name}`] ?? process.env[`MOBILECODEX_${name}`]
}

export function resolveStateDir(home = homedir(), exists = existsSync) {
  const configured = envValue('STATE')
  if (configured) return { dir: configured, legacy: false }
  const current = join(home, '.mobilelink')
  const legacy = join(home, '.mobilecodex')
  if (!exists(current) && exists(legacy)) return { dir: legacy, legacy: true }
  return { dir: current, legacy: false }
}
