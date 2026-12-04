import { randomBytes, timingSafeEqual, createHash, createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { getCookie, setCookie } from 'hono/cookie'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { WebSocket, WebSocketServer } from 'ws'
import { desktopClient } from './scripts/t3-desktop.mjs'
import { installNativeHost } from './scripts/t3-connection.mjs'
import { installSignedThreadAssets } from './scripts/thread-assets.mjs'
import { installAndroidUpdates } from './scripts/android-updates.mjs'
import { installThreadUploads } from './scripts/thread-uploads.mjs'
import { loadHarnessClient } from './scripts/harness-client.mjs'
import { harnessConversations } from './scripts/harness-conversations.mjs'
import { loadClaudeConversations } from './scripts/claude-conversations.mjs'
import { loadAntigravityConversations } from './scripts/antigravity-conversations.mjs'
import { discoverHarness } from './scripts/harness.mjs'
import queue from './scripts/desktop-queue.cjs'

const port = Number(process.env.PORT || 3773)
const configuredOrigin = process.env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, '') || null
const requestOrigin = (host, proto) => configuredOrigin ||
  (host ? `${String(proto || 'http').split(',')[0].trim() || 'http'}://${host}` : '')
const state = process.env.MOBILECODEX_STATE || join(homedir(), '.mobilecodex')
process.env.PATH = [join(state, 'managed-engines', 'bin'), process.env.PATH || '/usr/bin:/bin'].join(delimiter)
mkdirSync(state, { recursive: true, mode: 0o700 })
const keyFile = join(state, 'pairing-key')
try { writeFileSync(keyFile, randomBytes(30).toString('base64url')+'\n', {mode:0o600,flag:'wx'}) }
catch (error) { if (error.code !== 'EEXIST') throw error }
const key = readFileSync(keyFile, 'utf8').trim()
if (key.length < 32) throw Error('Invalid pairing key')
const digest = value => createHash('sha256').update(value).digest()
const cookie = createHmac('sha256', key).update('mobilecodex-owner-v1').digest('hex')
const nativeToken = createHmac('sha256', key).update('mobilecodex-native-v1').digest('hex')
const nativeAuth = header => typeof header === 'string' && matches(header, 'Bearer '+nativeToken)
const matches = (a,b) => typeof a === 'string' && timingSafeEqual(digest(a), digest(b))
const app = new Hono()
app.use('*', async (c,next) => {
  c.header('Referrer-Policy','no-referrer')
  c.header('X-Content-Type-Options','nosniff')
  c.header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; media-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  if(c.req.path.startsWith('/api/')) c.header('Cache-Control','no-store')
  const signedUpload = c.req.method === 'POST' && c.req.path.startsWith('/api/attachments/upload/')
  const origin = requestOrigin(c.req.header('host'), c.req.header('x-forwarded-proto'))
  if(!signedUpload && !['GET','HEAD'].includes(c.req.method) && c.req.header('Origin') !== origin && !(c.req.header('Origin') == null && (nativeAuth(c.req.header('Authorization')) || ['/oauth/token','/api/pair'].includes(c.req.path)))) return c.text('Origin rejected',403)
  await next()
})
const pairAttempts = new Map()
app.use('/api/pair', bodyLimit({ maxSize: 4096, onError: c => c.json({error:'请求过大'},413) }))
app.post('/api/pair', async c => {
  const now = Date.now()
  const address = (c.req.header('x-forwarded-for') || '').split(',')[0].trim() ||
    c.env?.incoming?.socket?.remoteAddress || 'local'
  const attempts = (pairAttempts.get(address) || []).filter(time => time > now - 60_000)
  if (attempts.length >= 20) {
    pairAttempts.set(address, attempts)
    return c.json({error:'尝试过于频繁，请稍后再试'},429)
  }
  attempts.push(now)
  pairAttempts.delete(address)
  pairAttempts.set(address, attempts)
  if (pairAttempts.size > 512) pairAttempts.delete(pairAttempts.keys().next().value)
  const raw = await c.req.text()
  if (raw.length > 4096) return c.json({error:'请求过大'},413)
  let body
  try { body = JSON.parse(raw) } catch { return c.json({error:'请求格式无效'},400) }
  if (!body || typeof body !== 'object' || !matches(body.key,key)) return c.json({error:'配对码无效'},403)
  if (body.client === 'native') return c.json({token:nativeToken})
  const origin = requestOrigin(c.req.header('host'), c.req.header('x-forwarded-proto'))
  setCookie(c,'mc_owner',cookie,{httpOnly:true, secure: origin.startsWith('https:'), sameSite:'Strict', path:'/',maxAge:2592000})
  return c.json({ok:true})
})
const signedAssets = installSignedThreadAssets(app, key)
const uploads = installThreadUploads(app, state, key)
app.use('/api/*',async(c,next)=>{
  if (!matches(getCookie(c,'mc_owner'), cookie) && !nativeAuth(c.req.header('Authorization'))) return c.json({error:'请先配对'},401)
  c.set('yaPrincipal',{kind:'superuser'})
  await next()
})
app.get('/api/session', c=>c.json({ok:true}))
installAndroidUpdates(app, { state, signedAssets })
app.get('/api/mobilecodex/harness', async c => {
  try {
    const entry = await discoverHarness(process.env.DSH_HOME || join(homedir(), '.dsh'))
    return entry ? c.json(entry) : c.json({error:'请在这台 Mac 的 Harness 移动访问中启用 FRP。'}, 404)
  } catch {
    return c.json({error:'无法读取这台 Mac 的 Harness FRP 配置。'}, 503)
  }
})
let queueConnection
const desktopQueue=queue.createDesktopQueue({
  submissionsPath:join(state,'queue-submissions'),
  client: {
    request(method, params) {
      if (!queueConnection) {
        const connection = desktopClient(undefined, () => {
          if (queueConnection === connection) queueConnection = undefined
        })
        queueConnection = connection
      }
      return queueConnection.call(method, params)
    },
  },
})
queue.installDesktopQueueRoutes(app,{queue:desktopQueue})
let harness
try {
  const client = await loadHarnessClient(state)
  if (client) harness = harnessConversations(client)
} catch {
  console.error('Unable to load the local Harness bridge credential')
}
const claude = await loadClaudeConversations(state).catch(() => {
  console.error('Unable to load the local Claude Code bridge')
})
const antigravity = await loadAntigravityConversations(state).catch(() => {
  console.error('Unable to load the local Antigravity bridge')
})
const upgradeNative=installNativeHost(app,{key,matches,nativeToken,queue:desktopQueue,harness,claude,antigravity,signedAssets,uploads,state})
app.use('*',serveStatic({root:'./dist'}))
const server = serve({fetch:app.fetch,hostname:'127.0.0.1',port})
const sockets = new WebSocketServer({noServer:true,perMessageDeflate:{threshold:1024},maxPayload:1024*1024})
server.on('upgrade',(req,socket,head)=>{
  if(upgradeNative(req,socket,head))return
  const token = /(?:^|;\s*)mc_owner=([^;]+)/.exec(req.headers.cookie || '')?.[1]
  const origin = requestOrigin(req.headers.host, req.headers['x-forwarded-proto'])
  const browserAuthenticated = req.headers.origin === origin && matches(token,cookie)
  const nativeAuthenticated = (!req.headers.origin || req.headers.origin === origin) && nativeAuth(req.headers.authorization)
  if(req.url !== '/rpc' || !(browserAuthenticated || nativeAuthenticated)){
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    return
  }
  sockets.handleUpgrade(req,socket,head,client=>sockets.emit('connection',client))
})
const methods = new Set(['initialize','initialized','thread/list','thread/turns/list','thread/items/list','thread/read','thread/start','thread/resume','thread/unsubscribe','turn/start','turn/interrupt','turn/steer'])
sockets.on('connection',phone=>{
  phone.isAlive = true
  phone.on('pong',()=>{ phone.isAlive = true })
  const socketPath = join(process.env.CODEX_HOME || join(homedir(),'.codex'),'app-server-control','app-server-control.sock')
  const desktop = new WebSocket('ws+unix://localhost'+socketPath+':/rpc',{handshakeTimeout:5000,maxPayload:256*1024*1024})
  const requests = new Set()
  desktop.on('open',()=>{ if(phone.readyState===WebSocket.OPEN) phone.send(JSON.stringify({method:'mobile/ready'})) })
  desktop.on('message',data=>{
    if(phone.readyState!==WebSocket.OPEN) return
    try {
      const msg=JSON.parse(data)
      if(msg?.method && msg.id!=null) {
        if(requests.size>=2048) requests.delete(requests.values().next().value)
        requests.add(msg.id)
      }
      if(msg?.method==='serverRequest/resolved' && msg.params?.requestId!=null) requests.delete(msg.params.requestId)
      phone.send(data.toString())
    } catch {
      desktop.terminate()
      phone.close(1011,'Desktop protocol error')
    }
  })
  phone.on('message',data=>{
    try {
      const msg=JSON.parse(data)
      if(desktop.readyState!==WebSocket.OPEN) throw Error('Desktop disconnected')
      if(msg.method ? !methods.has(msg.method) : !requests.delete(msg.id)) throw Error('Unsupported request')
      desktop.send(JSON.stringify(msg))
    } catch(error){phone.close(1008,error.message.slice(0,100))}
  })
  phone.on('close',()=>desktop.terminate())
  phone.on('error',()=>desktop.terminate())
  desktop.on('error',()=>phone.close(1011,'Codex unavailable'))
  desktop.on('close',()=>phone.close(1011,'Codex disconnected'))
})
const rpcHeartbeat = setInterval(()=>{
  for(const client of sockets.clients){
    if(client.isAlive===false){ client.terminate(); continue }
    client.isAlive = false
    client.ping()
  }
},45_000)
rpcHeartbeat.unref()
let shuttingDown = false
function shutdown(){
  if(shuttingDown) return
  shuttingDown = true
  clearInterval(rpcHeartbeat)
  for(const client of sockets.clients) client.terminate()
  upgradeNative.close?.()
  queueConnection?.close?.()
  desktopQueue.close?.()
  server.close(()=>process.exit(0))
  setTimeout(()=>process.exit(0),3000).unref()
}
process.once('SIGTERM',shutdown)
process.once('SIGINT',shutdown)
