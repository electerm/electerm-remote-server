const { createServer } = require('node:http')
const { randomBytes, createHmac } = require('node:crypto')
const { WebSocketServer, WebSocket } = require('ws')

function integer (value, fallback, max = 86400) {
  const n = Number(value ?? fallback)
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('Invalid positive integer in server configuration')
  return n
}

function configuration (env = process.env) {
  const stun = env.STUN_URL ?? 'stun:stun.cloudflare.com:3478'
  const turn = env.TURN_URLS?.split(',').map(s => s.trim()).filter(Boolean) || []
  if (stun && !/^stun:[a-zA-Z0-9.-]+:\d+$/.test(stun)) throw new Error('Invalid STUN_URL')
  if (turn.length > 6 || turn.some(url => !/^turns?:[a-zA-Z0-9.-]+:\d+(\?transport=(udp|tcp))?$/.test(url)) ||
    (turn.length && (!env.TURN_SECRET || env.TURN_SECRET.length < 32))) {
    throw new Error('Configure TURN_URLS and a shared TURN_SECRET of at least 32 characters')
  }
  return {
    seconds: integer(env.SESSION_SECONDS, 300),
    capacity: integer(env.MAX_SESSIONS, 10, 10000),
    waiting: integer(env.MAX_WAITING, 100, 20000),
    waitSeconds: integer(env.INVITE_SECONDS, 600, 1800),
    setupSeconds: 60,
    stun,
    turn,
    secret: env.TURN_SECRET
  }
}

// One short-lived coturn REST credential per endpoint. Never send the shared key.
function iceServers (config) {
  const servers = config.stun ? [{ urls: [config.stun] }] : []
  if (config.turn.length) {
    const until = Math.ceil(Date.now() / 1000) + config.seconds + config.setupSeconds
    const username = until + ':' + randomBytes(12).toString('hex')
    const credential = createHmac('sha1', config.secret).update(username).digest('base64')
    servers.push({ urls: config.turn, username, credential })
  }
  return servers
}

function createBroker (config = configuration()) {
  const waiting = new Map()
  const sessions = new Set()
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify({ active: sessions.size, capacity: config.capacity, waiting: waiting.size }))
    }
    res.writeHead(404).end()
  })
  const wss = new WebSocketServer({
    server,
    path: '/v1',
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
    verifyClient: info => !info.origin
  })
  function send (socket, message) {
    socket.send(JSON.stringify(message))
  }
  function finish (ws, code, reason) {
    if (ws.done) return
    const pair = ws.pair
    if (pair) {
      clearTimeout(pair.timer)
      sessions.delete(pair)
    }
    for (const client of pair?.clients || [ws]) {
      client.done = true
      clearTimeout(client.timer)
      if (client.room) waiting.delete(client.room)
      client.close(code, reason)
    }
  }
  function pairWith (viewer, room) {
    const host = waiting.get(room)
    if (!host || host.readyState !== WebSocket.OPEN) return finish(viewer, 4404, 'unavailable')
    if (sessions.size >= config.capacity) return finish(viewer, 4429, 'full')
    // Reserve synchronously, including setup, before notifying either side.
    waiting.delete(room)
    const pair = { clients: [host, viewer], bytes: 0, frames: 0 }
    sessions.add(pair)
    pair.timer = setTimeout(() => finish(host, 4408, 'setup'), config.setupSeconds * 1000)
    for (const client of pair.clients) {
      clearTimeout(client.timer)
      client.pair = pair
      send(client, { type: 'paired', seconds: config.seconds, iceServers: iceServers(config) })
    }
  }

  function handle (ws, data, binary) {
    if (ws.done) return
    const pair = ws.pair
    if (binary && pair) {
      // Only TLS records for bounded signaling, never an unlimited media tunnel.
      pair.bytes += data.length
      const other = pair.clients.find(client => client !== ws)
      if (pair.bytes > 512 * 1024 || ++pair.frames > 512 || other.bufferedAmount > 256 * 1024 ||
        other.readyState !== WebSocket.OPEN) return finish(ws, 4400, 'limit')
      return other.send(data, { binary: true })
    }
    if (binary || data.length > 256) return finish(ws, 4400, 'invalid')
    const message = JSON.parse(data.toString())
    if (pair) {
      if (message.type !== 'active' || ws.active) return finish(ws, 4400, 'invalid')
      ws.active = true
      if (!pair.clients.every(client => client.active)) return
      clearTimeout(pair.timer)
      pair.timer = setTimeout(() => finish(ws, 4401, 'expired'), config.seconds * 1000)
      for (const client of pair.clients) send(client, { type: 'started' })
      return
    }
    if (ws.room) return finish(ws, 4400, 'invalid')
    if (message.type === 'join' && typeof message.room === 'string' && /^[a-f0-9]{32}$/.test(message.room)) {
      return pairWith(ws, message.room)
    }
    if (message.type !== 'host') return finish(ws, 4400, 'invalid')
    if (sessions.size >= config.capacity || waiting.size >= config.waiting) return finish(ws, 4429, 'full')
    clearTimeout(ws.timer)
    ws.room = randomBytes(16).toString('hex')
    waiting.set(ws.room, ws)
    ws.timer = setTimeout(() => finish(ws, 4408, 'invitation'), config.waitSeconds * 1000)
    send(ws, { type: 'waiting', room: ws.room, seconds: config.seconds })
  }

  wss.on('connection', ws => {
    ws.timer = setTimeout(() => finish(ws, 4408, 'hello'), 5000)
    ws.alive = true
    ws.on('pong', () => { ws.alive = true })
    ws.on('message', (data, binary) => {
      try { handle(ws, data, binary) } catch { finish(ws, 4400, 'invalid') }
    })
    ws.on('close', () => finish(ws, 4410, 'disconnected'))
    ws.on('error', () => finish(ws, 4410, 'disconnected'))
    if (wss.clients.size > config.waiting + config.capacity * 2 + 32) finish(ws, 4429, 'full')
  })
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive || ws.done) ws.terminate()
      else {
        ws.alive = false
        ws.ping()
      }
    }
  }, 15000)
  heartbeat.unref()
  server.once('close', () => clearInterval(heartbeat))
  server.shutdown = () => {
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    server.close()
  }
  return server
}

if (require.main === module) {
  const server = createBroker()
  server.listen(integer(process.env.PORT, 8787, 65535), process.env.BIND || '127.0.0.1', () => {
    console.log('Electerm Remote listening on port ' + server.address().port)
  })
  process.once('SIGTERM', server.shutdown)
  process.once('SIGINT', server.shutdown)
}

module.exports = { createBroker, configuration, iceServers }
