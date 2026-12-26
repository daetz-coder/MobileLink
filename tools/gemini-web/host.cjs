// Chrome Native Messaging host. Only a local process running as this user can
// access the private socket. Do not listen on a TCP port or persist messages.
const fs = require('node:fs')
const net = require('node:net')
const path = require('node:path')
const crypto = require('node:crypto')
const socket = path.join(__dirname, 'chrome.sock')
if (process.argv[2] !== 'chrome-extension://cmbmclkggljbgdhcnebomlndpilejcmp/') process.exit(1)
process.umask(0o077)
let current, pending = Buffer.alloc(0)
const limit = 1024 * 1024
function toChrome(object) {
  const data = Buffer.from(JSON.stringify(object))
  if (data.length > limit) throw Error('Frame too large')
  const header = Buffer.alloc(4)
  header.writeUInt32LE(data.length)
  process.stdout.write(Buffer.concat([header, data]))
}
process.stdin.on('data', data => {
  pending = Buffer.concat([pending, data])
  while (pending.length >= 4) {
    const length = pending.readUInt32LE(0)
    if (length > limit) process.exit(1)
    if (pending.length < length + 4) return
    const msg = JSON.parse(pending.subarray(4, length + 4))
    pending = pending.subarray(length + 4)
    if (current?.id && msg.id === current.id) current.conn.write(JSON.stringify(msg) + '\n')
  }
})
process.stdin.on('end', () => process.exit())
const server = net.createServer(conn => {
  if (current) return conn.destroy()
  const id = crypto.randomUUID()
  current = { id, conn }
  let buffer = ''
  conn.setEncoding('utf8')
  conn.on('data', chunk => {
    buffer += chunk
    if (buffer.length > limit) return conn.destroy()
    let end
    while ((end = buffer.indexOf('\n')) >= 0) {
      try { toChrome({ ...JSON.parse(buffer.slice(0, end)), id }) }
      catch { return conn.destroy() }
      buffer = buffer.slice(end + 1)
    }
  })
  conn.on('error', () => conn.destroy())
  conn.on('close', () => {
    if (current?.conn === conn) {
      current = null
      toChrome({ id, type: 'cancel' })
    }
  })
})
function listen() {
  server.listen(socket, () => fs.chmodSync(socket, 0o600))
}
// Never displace another connected Chrome profile.
if (fs.existsSync(socket)) {
  const check = net.connect(socket, () => process.exit(1))
  check.once('error', e => {
    if (e.code !== 'ECONNREFUSED') process.exit(1)
    fs.unlinkSync(socket)
    listen()
  })
} else listen()
