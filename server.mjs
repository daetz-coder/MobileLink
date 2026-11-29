import { randomBytes, timingSafeEqual, createHash, createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { WebSocket, WebSocketServer } from 'ws'
import { desktopClient } from './scripts/t3-desktop.mjs'
import { installNativeHost } from './scripts/t3-connection.mjs'
import { loadHarnessClient } from './scripts/harness-client.mjs'
import { harnessConversations } from './scripts/harness-conversations.mjs'
import { discoverHarness } from './scripts/harness.mjs'
import queue from './scripts/desktop-queue.cjs'

const port = Number(process.env.PORT || 3773)
const origin = process.env.PUBLIC_ORIGIN || 'https://t3-123-57-64-231.sslip.io'
const state = process.env.MOBILECODEX_STATE || join(homedir(), '.mobilecodex')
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
  c.header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
  if(c.req.path.startsWith('/api/')) c.header('Cache-Control','no-store')
  if(!['GET','HEAD'].includes(c.req.method) && c.req.header('Origin') !== origin && !(c.req.header('Origin') == null && (nativeAuth(c.req.header('Authorization')) || ['/oauth/token','/api/pair'].includes(c.req.path)))) return c.text('Origin rejected',403)
  await next()
})
app.post('/api/pair', async c => {
  const body = await c.req.json()
  if (!matches(body.key,key)) return c.json({error:'配对码无效'},403)
  if (body.client === 'native') return c.json({token:nativeToken})
  setCookie(c,'mc_owner',cookie,{httpOnly:true, secure: origin.startsWith('https:'), sameSite:'Strict', path:'/',maxAge:2592000})
  return c.json({ok:true})
})
app.use('/api/*',async(c,next)=>{
  if (!matches(getCookie(c,'mc_owner'), cookie) && !nativeAuth(c.req.header('Authorization'))) return c.json({error:'请先配对'},401)
  c.set('yaPrincipal',{kind:'superuser'})
  await next()
})
app.get('/api/session', c=>c.json({ok:true}))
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
const upgradeNative=installNativeHost(app,{key,matches,nativeToken,queue:desktopQueue,harness})
app.use('*',serveStatic({root:'./dist'}))
const server = serve({fetch:app.fetch,hostname:'127.0.0.1',port})
const sockets = new WebSocketServer({noServer:true,perMessageDeflate:{threshold:1024},maxPayload:1024*1024})
server.on('upgrade',(req,socket,head)=>{
  if(upgradeNative(req,socket,head))return
  const token = /(?:^|;\s*)mc_owner=([^;]+)/.exec(req.headers.cookie || '')?.[1]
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
  const socketPath = join(process.env.CODEX_HOME || join(homedir(),'.codex'),'app-server-control','app-server-control.sock')
  const desktop = new WebSocket('ws+unix://localhost'+socketPath+':/rpc',{handshakeTimeout:5000,maxPayload:256*1024*1024})
  const requests = new Set()
  desktop.on('open',()=>{ if(phone.readyState===WebSocket.OPEN) phone.send(JSON.stringify({method:'mobile/ready'})) })
  desktop.on('message',data=>{
    if(phone.readyState!==WebSocket.OPEN) return
    const msg=JSON.parse(data)
    if(msg.method && msg.id!=null) requests.add(msg.id)
    if(msg.method==='serverRequest/resolved') requests.delete(msg.params.requestId)
    phone.send(data.toString())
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
