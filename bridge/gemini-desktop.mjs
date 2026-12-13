import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

export function geminiDesktop(state) {
  const source = fileURLToPath(new URL('./gemini-mac-ax.swift', import.meta.url))
  const directory = join(state, 'gemini')
  const binary = join(directory, 'gemini-mac-ax')
  let ready
  async function compile() {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const digest = createHash('sha256').update(await readFile(source)).digest('hex')
    const marker = binary + '.sha256'
    if ((await readFile(marker, 'utf8').catch(() => '')) === digest &&
        await access(binary).then(() => true, () => false)) return
    const temp = binary + '.' + randomUUID()
    try {
      await promisify(execFile)('/usr/bin/swiftc', [source, '-o', temp], { timeout: 90000 })
      await rename(temp, binary)
      await writeFile(marker, digest)
    } finally { await rm(temp, { force: true }) }
  }
  return async function run(command, input = {}, onEvent = () => {}, signal) {
    await (ready ??= compile().catch(error => { ready = null; throw error }))
    signal?.throwIfAborted()
    const child = spawn(binary, [command], { timeout: command === 'send' ? 630000 : 15000, stdio: ['pipe','pipe','ignore'] })
    const closed = new Promise(resolve => {
      child.once('error', () => resolve(-1))
      child.once('close', resolve)
    })
    const stop = () => child.kill('SIGUSR1')
    signal?.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(input))
    let last
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        last = JSON.parse(line)
        if (last.type === 'error') throw Error(last.message)
        onEvent(last)
      }
      if (last?.type === 'interrupted') throw Error('Gemini 已中断')
      if (await closed !== 0 || last?.type !== (command === 'send' ? 'result' : command))
        throw Error('Gemini Desktop 未确认结果，请检查 Mac')
      return last
    } finally {
      signal?.removeEventListener('abort', stop)
      if (child.exitCode === null && !child.signalCode) child.kill()
      await closed
    }
  }
}
