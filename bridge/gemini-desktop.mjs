import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { terminateChild } from './chat-bridge-core.mjs'

const defaultVirtualDisplayName = 'MobileLink Gemini'

export function geminiDesktop(state) {
  const source = fileURLToPath(new URL('./gemini-mac-ax.swift', import.meta.url))
  const vdisplaySource = fileURLToPath(new URL('./gemini-vdisplay.m', import.meta.url))
  const directory = join(state, 'gemini')
  const binary = join(directory, 'gemini-mac-ax')
  const vdisplayBinary = join(directory, 'gemini-vdisplay')
  let ready, vdisplayReady, vdisplayChild = null, activeDisplayName = ''

  async function compileHelper(src, out, compiler, args) {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const digest = createHash('sha256').update(await readFile(src)).digest('hex')
    const marker = out + '.sha256'
    if ((await readFile(marker, 'utf8').catch(() => '')) === digest &&
        await access(out).then(() => true, () => false)) return
    const temp = out + '.' + randomUUID()
    try {
      await promisify(execFile)(compiler, [...args, src, '-o', temp], { timeout: 90000 })
      await rename(temp, out)
      await writeFile(marker, digest)
    } finally { await rm(temp, { force: true }) }
  }

  async function ensureVirtualDisplay() {
    if (process.env.MOBILELINK_GEMINI_DISPLAY || process.env.MOBILELINK_GEMINI_VIRTUAL_DISPLAY !== '1') return ''
    if (vdisplayChild && vdisplayChild.exitCode === null && !vdisplayChild.signalCode && activeDisplayName) {
      return activeDisplayName
    }
    await compileHelper(vdisplaySource, vdisplayBinary, '/usr/bin/clang', [
      '-fobjc-arc', '-framework', 'Foundation', '-framework', 'CoreGraphics',
    ])
    if (closed) return ''
    const name = process.env.MOBILELINK_GEMINI_VIRTUAL_DISPLAY_NAME?.trim() || defaultVirtualDisplayName
    return await new Promise((resolve, reject) => {
      const child = spawn(vdisplayBinary, [name], { stdio: ['pipe', 'pipe', 'ignore'] })
      vdisplayChild = child
      child.stdin?.on('error', () => {})
      const rl = createInterface({ input: child.stdout })
      let settled = false
      const finish = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        rl.close()
        fn(value)
      }
      const timer = setTimeout(() => {
        if (!settled) {
          try { child.kill() } catch {}
          finish(reject, Error('虚拟显示器启动超时'))
        }
      }, 10000)
      timer.unref?.()
      child.once('error', error => {
        finish(reject, error)
      })
      child.once('close', () => {
        if (vdisplayChild === child) { vdisplayChild = null; activeDisplayName = ''; vdisplayReady = null }
        finish(reject, Error('虚拟显示器进程异常退出'))
      })
      rl.once('line', line => {
        try {
          const event = JSON.parse(line)
          if (event.type === 'ready' && event.name) {
            activeDisplayName = event.name
            finish(resolve, event.name)
            return
          }
          try { child.kill() } catch {}
          finish(reject, Error(event.message || '无法创建虚拟显示器'))
        } catch {
          try { child.kill() } catch {}
          finish(reject, Error('虚拟显示器返回无效状态'))
        }
      })
    })
  }

  async function run(command, input = {}, onEvent = () => {}, signal) {
    await (ready ??= compileHelper(source, binary, '/usr/bin/swiftc', []).catch(error => { ready = null; throw error }))
    let virtualDisplay = ''
    if (process.env.MOBILELINK_GEMINI_VIRTUAL_DISPLAY === '1' && !process.env.MOBILELINK_GEMINI_DISPLAY) {
      virtualDisplay = await (vdisplayReady ??= ensureVirtualDisplay().catch(error => {
        vdisplayReady = null
        throw error
      }))
    }
    signal?.throwIfAborted()
    const env = virtualDisplay ? { ...process.env, MOBILELINK_GEMINI_DISPLAY: virtualDisplay } : process.env
    const child = spawn(binary, [command], {
      env,
      timeout: command === 'send' ? 630000 : command === 'scan' ? 120000 : 25000,
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const closed = new Promise(resolve => {
      child.once('error', () => resolve(-1))
      child.once('close', resolve)
    })
    const stop = () => child.kill('SIGUSR1')
    signal?.addEventListener('abort', stop, { once: true })
    child.stdin.on('error', () => {})
    const control = {
      write(payload) {
        if (child.stdin.destroyed || child.stdin.writableEnded) {
          throw Error('This Gemini Desktop request has already closed.')
        }
        child.stdin.write(JSON.stringify(payload) + '\n')
      },
    }
    if (command === 'send') child.stdin.write(JSON.stringify(input) + '\n')
    else child.stdin.end(JSON.stringify(input) + '\n')
    let last
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        let parsed
        try { parsed = JSON.parse(line) } catch { continue }
        last = parsed
        if (last.type === 'error') throw Object.assign(Error(last.message), { code: last.code })
        onEvent(last, control)
      }
      if (last?.type === 'interrupted') throw Error('Gemini 已中断')
      if (await closed !== 0 || last?.type !== (command === 'send' ? 'result' : command))
        throw Error('Gemini Desktop 未确认结果，请检查 Mac')
      return last
    } finally {
      signal?.removeEventListener('abort', stop)
      if (!child.stdin.destroyed && !child.stdin.writableEnded) {
        try { child.stdin.end() } catch {}
      }
      if (child.exitCode === null && !child.signalCode) terminateChild(child)
      await closed
    }
  }

  let closed = false
  run.close = () => {
    closed = true
    vdisplayReady = null
    activeDisplayName = ''
    if (vdisplayChild && vdisplayChild.exitCode === null && !vdisplayChild.signalCode) {
      try { vdisplayChild.stdin?.end() } catch {}
      try { vdisplayChild.kill('SIGTERM') } catch {}
    }
    vdisplayChild = null
  }
  return run
}
