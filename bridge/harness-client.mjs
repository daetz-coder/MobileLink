import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { request as http, Agent as HttpAgent } from 'node:http'
import { request as https, Agent as HttpsAgent } from 'node:https'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { WebSocket } from 'ws'

const token = value => typeof value === 'string' && /^[\w.-]+$/.test(value)
const deviceId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)

function origin(value, protocol) {
  const url = new URL(value)
  if (url.protocol !== protocol || url.href !== url.origin + '/') throw Error('Invalid Harness origin')
  return url
}

const httpKeepAliveAgent = new HttpAgent({ keepAlive: true, maxSockets: 16 })
const httpsKeepAliveAgent = new HttpsAgent({ keepAlive: true, maxSockets: 16 })
const caAgents = new Map()
function httpsAgentFor(ca) {
  if (!ca) return httpsKeepAliveAgent
  let agent = caAgents.get(ca)
  if (!agent) {
    if (caAgents.size >= 16) caAgents.delete(caAgents.keys().next().value)
    agent = new HttpsAgent({ ca, keepAlive: true, maxSockets: 16 })
    caAgents.set(ca, agent)
  }
  return agent
}

function json(url, path, { body, ca, headers } = {}) {
  return new Promise((resolve, reject) => {
    const isHttps = url.protocol === 'https:'
    const req = (isHttps ? https : http)(new URL(path, url), {
      agent: isHttps ? httpsAgentFor(ca) : httpKeepAliveAgent,
      signal: AbortSignal.timeout(8000),
      method: body === undefined ? 'GET' : 'POST',
      headers: { Origin: url.origin, 'Content-Type': 'application/json', ...headers },
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume()
        reject(Object.assign(Error('Harness returned HTTP ' + res.statusCode), { status: res.statusCode }))
        return
      }
      const chunks = []
      let size = 0
      res.on('data', chunk => {
        size += chunk.length
        if (size > 32 * 1024 * 1024) req.destroy(Error('Harness response exceeded size limit'))
        else chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
        catch { reject(Error('Invalid Harness response')) }
      })
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

export const harnessCredentialPath = state => join(state, 'harness-device.json')

export function harnessManagement(localOrigin) {
  const local = origin(localOrigin, 'http:')
  if (!['127.0.0.1', '[::1]'].includes(local.hostname)) throw Error('Use the Harness loopback origin')
  const manage = (path, body) => json(local, '/api/mobile-access/lan/' + path, { body })
  return {
    async gatewayOrigin() {
      const { gateway } = await manage('status')
      return origin(gateway.origin, 'https:')
    },
    async pair(ca) {
      const { gateway, pairing } = await manage('status')
      if (pairing?.open !== false) throw Error('Close the existing Harness pairing window first')
      if (!gateway?.origin) throw Error('Enable LAN mobile access in Harness first')
      const url = origin(gateway.origin, 'https:')
      // Verify the listener and its certificate before opening a pairing window.
      await json(url, '/mobile-access/auth/native-probe', { ca, body: { deviceToken: '' } })
        .catch(error => { if (error.status !== 400 && error.status !== 401) throw error })
      const { token: code } = await manage('pairing/open', { ttlMs: 10000 })
      const paired = await json(url, '/mobile-access/auth/native-pair', {
        ca, body: { token: code, label: 'MobileLink Mac' },
      })
      if (!deviceId(paired.deviceId) || !token(paired.deviceToken)) throw Error('Invalid Harness device credential')
      return { origin: url.origin, ca, deviceId: paired.deviceId, deviceToken: paired.deviceToken }
    },
    async revoke(id) {
      if (!deviceId(id)) throw Error('Invalid Harness device ID')
      await manage('devices/revoke', { deviceId: id }).catch(error => {
        if (error.status !== 404) throw error
      })
    },
  }
}

export function createHarnessClient(credential, resolveGateway) {
  const { deviceId: id, deviceToken, ca } = credential
  const url = origin(credential.origin, 'https:')
  if (!deviceId(id) || !token(deviceToken) || typeof ca !== 'string' || !ca.includes('-----BEGIN CERTIFICATE-----'))
    throw Error('Invalid Harness device credential')
  let session, renewal
  async function authorize() {
    if (session?.sessionExpiresAt > Date.now() + 30000) return session
    renewal ??= (async () => {
      const gateway = resolveGateway ? await resolveGateway().catch(() => url) : url
      const value = await json(gateway, '/mobile-access/auth/native-renew', { ca, body: { deviceToken } })
      if (value.deviceId !== id || !token(value.sessionToken) || !token(value.csrfToken) ||
          !Number.isFinite(value.sessionExpiresAt) || value.sessionExpiresAt <= Date.now())
        throw Error('Invalid Harness session credential')
      return session = { ...value, gateway }
    })().finally(() => { renewal = null })
    return renewal
  }
  const sessionHeaders = auth => ({
    Cookie: '__Host-dsh_ma_session=' + auth.sessionToken + '; __Host-dsh_ma_csrf=' + auth.csrfToken,
    'x-dsh-mobile-csrf': auth.csrfToken,
  })
  async function call(method, args) {
    const auth = await authorize()
    const rpcId = randomUUID()
    const response = await json(auth.gateway, '/api/' + method, {
      ca,
      headers: sessionHeaders(auth),
      body: { type: 'client-request', rpcId, method, payload: { args } },
    }).catch(error => {
      if ((!error.status || error.status === 401) && session === auth) session = null
      throw error
    })
    if (response?.rpcId !== rpcId) throw Error('Invalid Harness RPC response')
    if (response.result?.ok !== true) {
      const code = response.result?.error?.code
      throw Error('Harness RPC failed' + (typeof code === 'string' && /^[\w/-]+$/.test(code) ? ' (' + code + ')' : ''))
    }
    return response.result.value
  }
  function openStream(endpoint, args, onFrame, onClose) {
    let socket, stopped = false
    const close = () => {
      if (stopped) return
      stopped = true
      socket?.terminate()
      onClose()
    }
    void authorize().then(auth => {
      if (stopped) return
      const target = new URL('/api/remote.mux', auth.gateway)
      target.protocol = 'wss:'
      socket = new WebSocket(target, {
        ca, origin: auth.gateway.origin, headers: sessionHeaders(auth),
        handshakeTimeout: 8000, maxPayload: 32 * 1024 * 1024,
      })
      socket.on('unexpected-response', (req, response) => {
        if (response.statusCode === 401 && session === auth) session = null
        req.destroy()
        close()
      })
      socket.on('error', () => {
        if (session === auth) session = null
        close()
      })
      socket.on('close', close)
      socket.on('open', () => socket.send(JSON.stringify({
        type: 'open', streamId: 'session', endpoint, payload: { args },
      })))
      socket.on('message', raw => {
        try {
          const frame = JSON.parse(raw)
          if (frame.streamId !== 'session') return
          if (frame.type === 'item') onFrame(frame.value)
          else close()
        } catch { close() }
      })
    }).catch(close)
    return close
  }

  return {
    async list() {
      const value = await call('session/list', { _request: {} })
      if (!Array.isArray(value?.items)) throw Error('Invalid Harness session list')
      return value.items
    },
    follow: (request, onFrame, onClose) => openStream('session/follow', { request }, onFrame, onClose),
    followWorkspace: (onFrame, onClose) => openStream('workspace/follow', {}, onFrame, onClose),
    followInteractions: (onFrame, onClose) => openStream('$events', {}, onFrame, onClose),
    answerInteraction: outcome => call('$events/result', outcome),
    modelCatalog: () => call('session/modelCatalog', {}),
    selectModel: request => call('session/selectModel', { request }),
    archive: request => call('workspace/archiveSession', { request }),
    unarchive: request => call('workspace/unarchiveSession', { request }),
    pin: request => call('workspace/pinSession', { request }),
    unpin: request => call('workspace/unpinSession', { request }),
    events: request => call('session/events', { request }),
    state: request => call('session/state', { request }),
    create: request => call('session/create', { request }),
    prompt: request => call('session/prompt', { request }),
    projections: request => call('session/projections', { request }),
    updateQueue: request => call('session/updateQueue', { request }),
    cancel: request => call('session/cancel', { request }),
    rename: request => call('session/rename', { request }),
  }
}

export async function loadHarnessClient(state) {
  try {
    const credential = JSON.parse(await readFile(harnessCredentialPath(state), 'utf8'))
    return createHarnessClient(credential, async () => {
      const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
      const setup = JSON.parse(await readFile(join(dshHome, 'mobile-access', 'setup.json'), 'utf8'))
      return harnessManagement(setup.upstreamOrigin).gatewayOrigin()
    })
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}
