import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, copyFileSync, writeFileSync, chmodSync, realpathSync } from 'node:fs'
import { resolveStateDir } from '../../bridge/state-dir.mjs'
const dir = join(resolveStateDir().dir, 'gemini', 'web')
const hosts = join(homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts')
for (const folder of [dir, join(dir,'extension'), hosts]) mkdirSync(folder, {recursive:true,mode:0o700})
for (const name of ['host.cjs','extension/manifest.json','extension/worker.js']) {
  copyFileSync(fileURLToPath(new URL(name,import.meta.url)),join(dir,name))
}
const launcher = join(dir,'native')
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
const node = ['/opt/homebrew/bin/node','/usr/local/bin/node'].find(candidate => {
  try { return realpathSync(candidate) === process.execPath } catch { return false }
}) ?? process.execPath
writeFileSync(launcher, '#!/bin/sh\nexec '+quote(node)+' '+quote(join(dir,'host.cjs'))+' "$@"\n')
chmodSync(launcher,0o700)
writeFileSync(join(hosts,'com.mobilelink.gemini.json'),JSON.stringify({
  name:'com.mobilelink.gemini', type:'stdio', path:launcher, description:'MobileLink Gemini',
  allowed_origins:['chrome-extension://cmbmclkggljbgdhcnebomlndpilejcmp/'],
},null,2),{mode:0o600})
console.log(join(dir,'extension'))
