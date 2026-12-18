import { randomBytes, timingSafeEqual, createHash, createHmac } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { Hono } from 'hono'
import { getCookie } from 'hono/cookie'
import { installPairRoute } from './native-host/auth.mjs'
import { serve } from '@hono/node-server'
import { desktopClient } from './t3-desktop.mjs'
import { installNativeHost } from './t3-connection.mjs'
import { installSignedThreadAssets } from './thread-assets.mjs'
import { installThreadUploads } from './thread-uploads.mjs'
import { loadClaudeConversations } from './claude-conversations.mjs'
import { loadGeminiConversations } from './gemini-conversations.mjs'
import { loadAntigravityConversations } from './antigravity-conversations.mjs'
import queue from './desktop-queue.cjs'
import { resolveStateDir } from './state-dir.mjs'

const port = Number(process.env.PORT || 3773)
const configuredOrigin = process.env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, '') || null
const trustProxy = process.env.TRUST_PROXY === '1'
const validHost = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i
const tailnetHost = /^(?:[a-z0-9-]+\.)+ts\.net(?::\d{1,5})?$/i
const requestOrigin = (host, proto) => {
  if (configuredOrigin) return configuredOrigin
  const cleanHost = typeof host === 'string' ? host.trim() : ''
  if (!cleanHost || !validHost.test(cleanHost)) return ''
  const rawProto = (trustProxy || tailnetHost.test(cleanHost))
    ? String(proto || 'http').split(',')[0].trim().toLowerCase()
    : 'http'
  const scheme = rawProto === 'https' ? 'https' : 'http'
  return `${scheme}://${cleanHost}`
}
const resolvedState = resolveStateDir()
const state = resolvedState.dir
if (resolvedState.legacy) console.error('MobileLink 正在使用旧状态目录 ~/.mobilecodex；可将该目录重命名为 ~/.mobilelink 完成迁移。')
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
  const reqOrigin = c.req.header('Origin')
  if(!signedUpload && !['GET','HEAD'].includes(c.req.method) && (!origin || reqOrigin !== origin) && !(reqOrigin == null && (nativeAuth(c.req.header('Authorization')) || ['/oauth/token','/api/pair'].includes(c.req.path)))) return c.text('Origin rejected',403)
  await next()
})
installPairRoute(app, { key, matches, nativeToken, cookie, requestOrigin })
const signedAssets = installSignedThreadAssets(app, key)
const uploads = installThreadUploads(app, state, key)
app.use('/api/*',async(c,next)=>{
  if (!matches(getCookie(c,'mc_owner'), cookie) && !nativeAuth(c.req.header('Authorization'))) return c.json({error:'请先配对'},401)
  c.set('yaPrincipal',{kind:'superuser'})
  await next()
})
app.get('/api/session', c=>c.json({ok:true}))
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
const claude = await loadClaudeConversations(state).catch(() => {
  console.error('Unable to load the local Claude Code bridge')
})
const antigravity = await loadAntigravityConversations(state).catch(() => {
  console.error('Unable to load the local Antigravity bridge')
})
const gemini = await loadGeminiConversations(state).catch(() => {
  console.error('Unable to load the Gemini Desktop bridge')
})
const upgradeNative=installNativeHost(app,{key,matches,nativeToken,queue:desktopQueue,claude,antigravity,gemini,signedAssets,uploads,state})
void upgradeNative.refreshUsageAccounts?.().catch(() => {})
const server = serve({fetch:app.fetch,hostname:'127.0.0.1',port})
server.on('upgrade',(req,socket,head)=>{
  if(upgradeNative(req,socket,head))return
  socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
})
// Start the first provider scan after binding. A phone arriving now shares the same read.
setImmediate(() => { if (!shuttingDown) void upgradeNative.warmCatalog().catch(() => {}); });
let shuttingDown = false
function shutdown(){
  if(shuttingDown) return
  shuttingDown = true
  upgradeNative.close?.()
  uploads.close?.()
  claude?.close?.()
  antigravity?.close?.()
  const workspaceWrites = gemini?.close?.()
  queueConnection?.close?.()
  desktopQueue.close?.()
  server.close(() => {
    // An HTTP detail request can record a fingerprint while the server drains.
    void Promise.allSettled([upgradeNative.flushFingerprints(), workspaceWrites])
      .then(() => process.exit(0))
  })
  setTimeout(()=>process.exit(0),3000).unref()
}
process.once('SIGTERM',shutdown)
process.once('SIGINT',shutdown)
