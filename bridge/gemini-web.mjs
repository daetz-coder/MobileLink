import { connect } from 'node:net'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { setTimeout as wait } from 'node:timers/promises'

const webRoute = /^\/(?:u\/\d+\/)?app\/[a-f0-9]{16}$/
const normalize = text => typeof text === 'string'
  ? text.normalize('NFC').replace(/[\uFFFC\uFEFF\u200B]/gu, '').replace(/\s+/gu, ' ').trim() : ''

function sameQuestion(expected, observed) {
  const query = normalize(expected), visible = normalize(observed)
  // Gemini can render both a visible question and an accessible heading.
  return Boolean(query && (query === visible || query + ' ' + query === visible))
}

// The native ID is not a web URL. A title can locate a candidate, never authorize a send.
export function matchesGeminiWebTurn(expected, proof) {
  const query = normalize(expected.query), answer = normalize(expected.answer)
  if (!webRoute.test(proof.path) || (expected.path && expected.path !== proof.path)) return false
  if (!query || !answer || (!expected.path && query.length + answer.length < 40)) return false
  return sameQuestion(query, proof.query) && answer === normalize(proof.answer)
}

function blocked(reason) {
  return Object.assign(Error(reason || '请解锁 Mac 后继续发送'), { code: 'GEMINI_LOCKED_BEFORE_SEND' })
}

// Each connection owns one background tab. A fresh 'verify' connection can only read.
async function exchange(socketPath, expected, signal, handle, idleMs) {
  signal.throwIfAborted()
  const socket = connect(socketPath)
  const lines = createInterface({ input: socket })
  const stop = () => socket.destroy()
  socket.once('close', () => lines.close())
  socket.setTimeout(idleMs, stop)
  signal.addEventListener('abort', stop, { once: true })
  try {
    const write = payload => socket.write(JSON.stringify(payload) + '\n')
    write(expected.usageOnly ? { type: 'usage' } : { type: 'verify', title: expected.title, path: expected.path })
    for await (const line of lines) {
      signal.throwIfAborted()
      const result = handle(JSON.parse(line), write, socket)
      if (result) return result
    }
  } finally {
    signal.removeEventListener('abort', stop)
    lines.close()
    socket.destroy()
  }
}

// The extension only returns the two labelled rows from the official zh-CN
// usage page. Resolve the local clock and year rollover on the same Mac.
export function parseGeminiUsageRows(rows, now = new Date()) {
  const usage = {}
  for (const name of ['session', 'weekly']) {
    const text = rows?.[name]
    if (typeof text !== 'string') continue
    const used = /已使用\s*(\d{1,3}(?:\.\d+)?)\s*%/.exec(text)
    if (!used || Number(used[1]) > 100) continue
    usage[name] = Number(used[1])
    const reset = /重置时间[：:]\s*(?:(\d{1,2})月\s*(\d{1,2})日\s*)?(\d{1,2}):(\d{2})/.exec(text)
    if (!reset || +reset[3] > 23 || +reset[4] > 59) continue
    const at = new Date(now)
    at.setHours(+reset[3], +reset[4], 0, 0)
    if (reset[1]) {
      at.setMonth(+reset[1] - 1, +reset[2])
      if (at.getMonth() !== +reset[1] - 1 || at.getDate() !== +reset[2]) continue
      if (at < now - 30 * 86400000) at.setFullYear(at.getFullYear() + 1)
    } else if (at < now - 300000) at.setDate(at.getDate() + 1)
    usage[name + 'ResetsAt'] = at.toISOString()
  }
  return usage
}

export function geminiWeb(state, { readbackDelay = 12000, pollDelay = 2500 } = {}) {
  const path = join(state, 'gemini', 'web', 'chrome.sock')

  async function readback(expected, text, signal) {
    const proof = await exchange(path, { path: expected.path }, signal, msg => msg, 35000)
    if (proof?.type !== 'proof' || !webRoute.test(expected.path) || proof.path !== expected.path ||
        !sameQuestion(text, proof.query) || !normalize(proof.answer)) return null
    // A repeated question with an unchanged answer cannot prove a new turn.
    if (matchesGeminiWebTurn(expected, proof)) return null
    return { markdown: proof.answer, webPath: proof.path }
  }

  return {
    connected: () => existsSync(path),
    async usage(signal) {
      const until = AbortSignal.any([signal, AbortSignal.timeout(12000)])
      const response = await exchange(path, { usageOnly: true }, until, msg => msg, 12000)
      return { usage: response?.type === 'usage' ? parseGeminiUsageRows(response.rows) : {} }
    },
    readback,
    async send(expected, text, onEvent, signal) {
      const timeout = AbortSignal.timeout(540000)
      const until = AbortSignal.any([signal, timeout])
      let authorized = false, submitted = false, verifiedPath
      try {
        const result = await exchange(path, expected, until, (msg, write, socket) => {
          if (msg.type === 'blocked' && !submitted) throw blocked(msg.reason)
          if (msg.type === 'proof' && !authorized) {
            if (!matchesGeminiWebTurn(expected, msg)) throw blocked('Gemini 网页历史不匹配')
            verifiedPath = msg.path
            authorized = true
            write({ type: 'send', path: verifiedPath, text })
          } else if (msg.type === 'submitted' && authorized && !submitted) {
            submitted = true
            socket.setTimeout(readbackDelay)
            onEvent({ type: 'submitted' })
          } else if (msg.type === 'snapshot' && submitted) {
            onEvent({ type: 'snapshot', text: msg.text })
          } else if (msg.type === 'result' && submitted && msg.path === verifiedPath && msg.markdown?.trim()) {
            return { markdown: msg.markdown, webPath: verifiedPath }
          } else return { unknown: true }
        }, 40000)
        if (result?.markdown) return result
      } catch (error) {
        if (error.code === 'GEMINI_LOCKED_BEFORE_SEND') throw error
      }
      if (!authorized) throw blocked()
      // A hidden tab can be throttled after clicking. Reopen the verified URL,
      // never send again. Require the same saved answer from two independent reads.
      let previous
      while (!until.aborted && existsSync(path)) {
        await wait(pollDelay, undefined, { signal: until })
        const result = await readback({ ...expected, path: verifiedPath }, text, until).catch(() => null)
        if (result && previous?.markdown === result.markdown) return result
        if (result && result.markdown !== previous?.markdown) onEvent({ type: 'snapshot', text: result.markdown })
        previous = result
      }
      throw Error('Gemini 网页提交结果不明，请先核对原对话，不会自动重发')
    },
  }
}
