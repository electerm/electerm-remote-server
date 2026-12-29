const { randomBytes, timingSafeEqual } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { snapshot } = require('./status')

function adminHandler (config, sessions, waiting) {
  if (!config.adminToken) return
  const expected = Buffer.from('Bearer ' + config.adminToken)
  const page = readFileSync(join(__dirname, 'admin.html'), 'utf8')
  const recent = []

  function report () {
    const now = Date.now()
    const status = snapshot(config, sessions.size, waiting.size, now)
    return {
      ...status,
      turn: { configured: config.turn.length > 0, limitMbps: config.relayMbps ?? null },
      pairs: Array.from(sessions, pair => {
        const { id, pairedAt, startedAt } = pair.admin
        return {
          id,
          pairedAt,
          startedAt,
          expiresAt: startedAt ? startedAt + config.seconds * 1000 : pairedAt + config.setupSeconds * 1000,
          limits: [...pair.notices]
        }
      }),
      events: recent.filter(event => now - event.at < 15 * 60 * 1000)
    }
  }

  function handle (req, res) {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (req.method !== 'GET') return res.writeHead(405, { Allow: 'GET' }).end()
    if (req.url === '/admin') {
      // The sign-in page is static. Session data requires a token on every request.
      const nonce = randomBytes(18).toString('base64')
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'nonce-" + nonce +
          "'; style-src 'nonce-" + nonce + "'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
      })
      return res.end(page.replaceAll('{{nonce}}', nonce))
    }
    if (req.url !== '/admin/data') return res.writeHead(404).end()
    const supplied = Buffer.from(req.headers.authorization || '')
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
      return res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end()
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(report()))
  }

  handle.paired = pair => {
    pair.admin = { id: randomBytes(6).toString('hex'), pairedAt: Date.now(), startedAt: null, seen: new Set() }
  }
  handle.started = pair => { pair.admin.startedAt = Date.now() }
  handle.record = (pair, endpoint, limit) => {
    const { id, seen, startedAt } = pair.admin
    const phase = startedAt ? 'connected' : 'setup'
    const key = [endpoint, limit, phase].join('/')
    if (seen.has(key)) return
    seen.add(key)
    // Keep only a short, bounded list of anonymous observations. Never retain sockets.
    recent.unshift({ id, at: Date.now(), side: endpoint === 0 ? 'host' : 'viewer', phase, limit })
    if (recent.length > 50) recent.pop()
  }
  return handle
}

module.exports = { adminHandler }
