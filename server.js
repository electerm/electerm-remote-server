const { directTls } = require('./direct-tls')
const { existsSync } = require('node:fs')
const { dailyLimit } = require('./daily')
const { statusHandler } = require('./status')
const { adminHandler } = require('./admin')
const { ipConfiguration, ipLimits } = require('./ip-limits')
const { createServer } = require('node:http')
const { randomBytes, createHmac, createHash } = require('node:crypto')
const { WebSocketServer, WebSocket } = require('ws')

const signalingBytes = 512 * 1024
const signalingFrames = 512

function integer (value, fallback, max = 86400) {
  const n = Number(value ?? fallback)
  if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new Error('Invalid positive integer in server configuration')
  return n
}

function configuration (env = process.env) {
  if (env.ADMIN_TOKEN && !/^[!-~]{32,256}$/.test(env.ADMIN_TOKEN)) {
    throw new Error('Set ADMIN_TOKEN to 32–256 printable ASCII characters without spaces')
  }
  const stun = env.STUN_URL ?? 'stun:stun.cloudflare.com:3478'
  const turn = env.TURN_URLS?.split(',').map(s => s.trim()).filter(Boolean) || []
  if (stun && !/^stun:[a-zA-Z0-9.-]+:\d+$/.test(stun)) throw new Error('Invalid STUN_URL')
  if (turn.length > 6 || turn.some(url => !/^turns?:[a-zA-Z0-9.-]+:\d+(\?transport=(udp|tcp))?$/.test(url)) ||
    (turn.length && (!env.TURN_SECRET || env.TURN_SECRET.length < 32))) {
    throw new Error('Configure TURN_URLS and a shared TURN_SECRET of at least 32 characters')
  }
  return {
    tls: env.TLS_PORT ? {
      port: integer(env.TLS_PORT, undefined, 65535),
      bind: env.TLS_BIND || '127.0.0.1',
      directory: env.TLS_DIR || 'state/tls'
    } : null,
    // Direct clients are never trusted to supply proxy headers.
    ip: ipConfiguration(env.TLS_PORT ? { ...env, TRUSTED_PROXIES: '' } : env),
    adminToken: env.ADMIN_TOKEN,
    dailyGB: env.MAX_DAILY_GB ? integer(env.MAX_DAILY_GB, undefined, 9000000) : 0,
    relayMbps: env.TURN_LIMIT_MBPS ? integer(env.TURN_LIMIT_MBPS, undefined, 1000000) : undefined,
    usageFile: env.DAILY_USAGE_FILE || '/run/electerm-remote/quota.json',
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
function iceServers (config, seconds = config.seconds) {
  const servers = config.stun ? [{ urls: [config.stun] }] : []
  if (config.turn.length) {
    const until = Math.ceil(Date.now() / 1000) + seconds + config.setupSeconds
    const username = until + ':' + randomBytes(12).toString('hex')
    const credential = createHmac('sha1', config.secret).update(username).digest('base64')
    servers.push({ urls: config.turn, username, credential })
  }
  return servers
}

function createBroker (config = configuration()) {
  const waiting = new Map()
  const sessions = new Set()
  // Keep a reusable address reserved during setup and sharing as well as
  // while waiting. Its public digest cannot be used to register a host.
  const hosts = new Map()
  const limits = ipLimits(config.ip ?? ipConfiguration({}), reason => admin?.count(reason))
  const status = statusHandler(config, sessions, waiting, limits)
  const admin = adminHandler(config, sessions, waiting, limits)
  const server = createServer((req, res) => {
    if (req.url === '/api/status') return status(req, res)
    if (admin && (req.url === '/admin' || req.url === '/admin/data')) return admin(req, res)
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      return res.end(JSON.stringify({ active: sessions.size, capacity: config.capacity, waiting: waiting.size }))
    }
    res.writeHead(404).end()
  })
  server.publicStatus = status
  server.admin = admin
  if (config.tls) server.tlsServer = directTls(config.tls.directory)
  const wss = new WebSocketServer({
    server: server.tlsServer || server,
    path: '/v1',
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
    verifyClient (info, done) {
      if (info.origin) return done(false, 401)
      limits.connect(info.req, done)
    }
  })
  function send (socket, message) {
    socket.send(JSON.stringify(message))
  }
  function finish (ws, code, reason) {
    if (ws.done) return
    // Only penalize a sender for its own traffic. A pair-wide limit or
    // backpressure from the receiving socket cannot establish fault.
    if (reason === 'invalid' || code === 1009 || reason === 'hello' ||
        ws.sentBytes > signalingBytes || ws.sentFrames > signalingFrames) limits.abnormal(ws.ipEntry)
    const pair = ws.pair
    if (pair) {
      clearTimeout(pair.timer)
      sessions.delete(pair)
      limits.release(pair)
    }
    for (const client of pair?.clients || [ws]) {
      client.done = true
      clearTimeout(client.timer)
      if (client.room) {
        if (waiting.delete(client.room)) client.ipEntry.waiting--
        hosts.delete(client.room)
      }
      client.close(code, reason)
    }
  }
  function enforceDailyLimit () {
    const exceeded = dailyLimit(config)
    if (!exceeded) return false
    for (const client of wss.clients) finish(client, ...exceeded)
    return true
  }
  // Only a current, server-issued credential can identify a pair. Rate
  // limiting is advisory here. Keep the call alive and deduplicate retries.
  server.reportTurnLimit = (username, limit) => {
    if (!username || !['bandwidth', 'allocations', 'relayCapacity'].includes(limit)) return
    for (const pair of sessions) {
      const endpoint = pair.clients.findIndex(client => client.turnUser === username)
      if (endpoint === -1) continue
      admin?.record(pair, endpoint, limit)
      if (pair.notices.has(limit)) return
      pair.notices.add(limit)
      const amount = limit === 'bandwidth' ? config.relayMbps : undefined
      for (const client of pair.clients) {
        if (client.notices && client.readyState === WebSocket.OPEN) send(client, { type: 'notice', limit, amount })
      }
    }
  }
  function pairWith (viewer, room) {
    const host = waiting.get(room)
    if (!host && hosts.has(room)) return finish(viewer, 4409, 'busy')
    if (!host || host.readyState !== WebSocket.OPEN) return finish(viewer, 4404, 'unavailable')
    if (sessions.size >= config.capacity) return finish(viewer, 4429, 'sessions:' + config.capacity)
    // Reserve synchronously, including setup, before notifying either side.
    const pair = { clients: [host, viewer], notices: new Set() }
    const rejected = limits.reserve(pair, config.seconds)
    if (rejected) return finish(viewer, ...rejected)
    waiting.delete(room)
    host.ipEntry.waiting--
    admin?.paired(pair)
    sessions.add(pair)
    pair.timer = setTimeout(() => finish(host, 4408, 'setup:' + config.setupSeconds), config.setupSeconds * 1000)
    for (const client of pair.clients) {
      clearTimeout(client.timer)
      client.pair = pair
      const servers = iceServers(config, pair.seconds)
      client.turnUser = servers.find(item => item.username)?.username
      send(client, { type: 'paired', seconds: pair.seconds, iceServers: servers })
    }
  }

  function handle (ws, data, binary) {
    if (ws.done) return
    const pair = ws.pair
    if (binary && pair) {
      // Only TLS records for bounded signaling, never an unlimited media tunnel.
      const other = pair.clients.find(client => client !== ws)
      if (other.readyState !== WebSocket.OPEN) return finish(ws, 4410, 'disconnected')
      ws.sentBytes += data.length
      ws.sentFrames++
      if (ws.sentBytes + other.sentBytes > signalingBytes) return finish(ws, 4400, 'bytes:512')
      if (ws.sentFrames + other.sentFrames > signalingFrames) return finish(ws, 4400, 'frames:512')
      if (other.bufferedAmount > 256 * 1024) return finish(ws, 4400, 'buffer:256')
      return other.send(data, { binary: true })
    }
    if (binary) return finish(ws, 4400, 'invalid')
    if (data.length > 256) return finish(ws, 1009, 'size')
    const message = JSON.parse(data.toString())
    if (pair) {
      if (message.type !== 'active' || ws.active) return finish(ws, 4400, 'invalid')
      ws.active = true
      if (!pair.clients.every(client => client.active)) return
      const rejected = limits.start(pair)
      if (rejected) return finish(ws, ...rejected)
      clearTimeout(pair.timer)
      pair.timer = setTimeout(() => finish(ws, 4401, 'expired:' + pair.seconds), pair.seconds * 1000)
      for (const client of pair.clients) send(client, { type: 'started' })
      return
    }
    if (config.dailyGB && enforceDailyLimit()) return
    ws.notices = message.notices === true
    if (ws.room) return finish(ws, 4400, 'invalid')
    if (message.type === 'join' && typeof message.room === 'string' && /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(message.room)) {
      return pairWith(ws, message.room)
    }
    const reusable = message.type === 'host-static'
    if (!reusable && message.type !== 'host') return finish(ws, 4400, 'invalid')
    if (reusable && (typeof message.key !== 'string' || !/^[a-f0-9]{64}$/.test(message.key))) {
      return finish(ws, 4400, 'invalid')
    }
    if (sessions.size >= config.capacity) return finish(ws, 4429, 'sessions:' + config.capacity)
    if (waiting.size >= config.waiting) return finish(ws, 4429, 'waiting:' + config.waiting)
    const rejected = limits.wait(ws.ipEntry)
    if (rejected) return finish(ws, ...rejected)
    clearTimeout(ws.timer)
    if (reusable) {
      const room = createHash('sha256').update(message.key).digest('hex')
      if (hosts.has(room)) return finish(ws, 4409, 'busy')
      ws.room = room
      hosts.set(room, ws)
    } else ws.room = randomBytes(16).toString('hex')
    waiting.set(ws.room, ws)
    ws.ipEntry.waiting++
    ws.timer = setTimeout(() => finish(ws, 4408, 'invitation:' + config.waitSeconds), config.waitSeconds * 1000)
    send(ws, { type: 'waiting', room: ws.room, seconds: config.seconds })
  }

  wss.on('connection', (ws, req) => {
    ws.ipEntry = req.ipEntry
    ws.sentBytes = 0
    ws.sentFrames = 0
    ws.timer = setTimeout(() => finish(ws, 4408, 'hello'), 5000)
    ws.alive = true
    ws.on('pong', () => { ws.alive = true })
    ws.on('message', (data, binary) => {
      try { handle(ws, data, binary) } catch { finish(ws, 4400, 'invalid') }
    })
    ws.on('close', () => finish(ws, 4410, 'disconnected'))
    ws.on('error', err => {
      if (err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') return finish(ws, 1009, 'size')
      if (err.code?.startsWith('WS_ERR_')) return finish(ws, 4400, 'invalid')
      finish(ws, 4410, 'disconnected')
    })
    if (wss.clients.size > config.waiting + config.capacity * 2 + 32) finish(ws, 4429, 'connections')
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
  const meter = config.dailyGB ? setInterval(enforceDailyLimit, 500).unref() : null
  server.once('close', () => {
    clearInterval(meter)
    clearInterval(heartbeat)
    limits.close()
    admin?.close()
  })
  server.shutdown = () => {
    for (const ws of wss.clients) {
      finish(ws, 4410, 'disconnected')
      ws.terminate()
    }
    wss.close()
    server.tlsServer?.close()
    server.close()
  }
  return server
}

if (require.main === module) {
  if (existsSync('.env')) process.loadEnvFile()
  const config = configuration()
  const server = createBroker(config)
  if (process.env.ELECTERM_NOTICE_SOCKET) require('./deploy/relay-notices')(server, process.env.ELECTERM_NOTICE_SOCKET)
  server.listen(integer(process.env.PORT, 8787, 65535), process.env.BIND || '127.0.0.1', () => {
    if (!config.tls) return console.log('Electerm Remote listening on port ' + server.address().port)
    const { port, bind } = config.tls
    server.tlsServer.listen(port, bind, () => {
      console.log('Electerm Remote WSS listening on ' + bind + ':' + port)
      console.log('Server public key fingerprint ' + server.tlsServer.fingerprint)
    })
  })
  process.once('SIGTERM', server.shutdown)
  process.once('SIGINT', server.shutdown)
}

module.exports = { createBroker, configuration, iceServers }
