const { randomBytes, timingSafeEqual } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { snapshot } = require('./status')
const { dailyUsage } = require('./daily')

function egressHistory (config) {
  const samples = []
  let previous = dailyUsage(config)
  const timer = setInterval(() => {
    const next = dailyUsage(config)
    const bytes = next && previous && next.day === previous.day && next.used >= previous.used
      ? next.used - previous.used
      : null
    samples.push({ at: Date.now(), bytes })
    if (samples.length > 15) samples.shift()
    previous = next
  }, 60000).unref()
  return { samples, close: () => clearInterval(timer) }
}

function adminHandler (config, sessions, waiting, limits) {
  if (!config.adminToken) return
  const expected = Buffer.from('Bearer ' + config.adminToken)
  const page = readFileSync(join(__dirname, 'admin.html'), 'utf8')
  const recent = []
  const history = config.dailyGB && egressHistory(config)
  const admission = {
    since: Date.now(),
    connections: 0,
    rate: 0,
    waiting: 0,
    sessions: 0,
    pairs: 0,
    minutes: 0,
    abnormal: 0,
    cooldown: 0,
    blocked: 0,
    tracked: 0
  }

  function report () {
    const now = Date.now()
    const status = snapshot(config, sessions.size, waiting.size, now, limits?.failed)
    return {
      ...status,
      journalFailed: !!limits?.failed,
      admission,
      egress: history ? history.samples : null,
      turn: { configured: config.turn.length > 0, limitMbps: config.relayMbps ?? null },
      pairs: Array.from(sessions, pair => {
        const { id, pairedAt } = pair.admin
        const startedAt = pair.startedAt ?? null
        return {
          id,
          pairedAt,
          startedAt,
          expiresAt: startedAt ? startedAt + pair.seconds * 1000 : pairedAt + config.setupSeconds * 1000,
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
    pair.admin = { id: randomBytes(6).toString('hex'), pairedAt: Date.now(), seen: new Set() }
  }
  handle.count = reason => { admission[reason]++ }
  handle.close = () => { if (history) history.close() }
  handle.record = (pair, endpoint, limit) => {
    const { id, seen } = pair.admin
    const phase = pair.startedAt ? 'connected' : 'setup'
    const key = [endpoint, limit, phase].join('/')
    if (seen.has(key)) return
    seen.add(key)
    // Keep only a short, bounded list of anonymous observations. Never retain sockets.
    recent.unshift({ id, at: Date.now(), side: endpoint === 0 ? 'host' : 'viewer', phase, limit })
    if (recent.length > 50) recent.pop()
  }
  return handle
}

module.exports = { adminHandler, egressHistory }
