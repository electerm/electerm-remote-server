const { dailyUsage } = require('./daily')
const tls = require('node:tls')

// Check the TLS listener and its certificate in the background. A status
// request must never create an allocation or open a connection to a peer.
function monitorRelay (server, options) {
  let state = 'checking'
  function check () {
    const socket = tls.connect({ ...options, rejectUnauthorized: true, timeout: 4000 })
    socket.once('secureConnect', () => {
      state = 'operational'
      socket.destroy()
    })
    socket.once('timeout', () => socket.destroy(new Error('TLS timeout')))
    socket.once('error', () => { state = 'unavailable' })
  }
  check()
  const timer = setInterval(check, 30000).unref()
  server.once('close', () => clearInterval(timer))
  return () => state
}

function snapshot (config, active, waiting, now = Date.now(), meterFailed = false) {
  // The public status consumer expects null usage during metering outages.
  const usage = meterFailed ? null : dailyUsage(config, now)
  const relay = config.relayStatus?.() || 'unmonitored'
  let status = 'operational'
  if (meterFailed || (config.dailyGB && !usage)) status = 'meter_unavailable'
  else if (usage && usage.used >= usage.bytes) status = 'quota_exhausted'
  else if (active >= config.capacity) status = 'sessions_full'
  else if (waiting >= config.waiting) status = 'invitations_full'
  else if (relay === 'unavailable') status = 'degraded'
  else if (relay === 'checking') status = 'checking'

  return {
    status,
    checkedAt: new Date(now).toISOString(),
    relayTls: relay,
    sessions: { active, capacity: config.capacity, maxSeconds: config.seconds },
    invitations: { waiting, capacity: config.waiting, maxSeconds: config.waitSeconds },
    traffic: config.dailyGB
      ? {
          limitBytes: config.dailyGB * 1e9,
          // Avoid exposing individual packet sizes to external observers.
          usedBytes: usage ? Math.floor(Math.min(usage.used, usage.bytes) / 1e6) * 1e6 : null,
          resetsAt: new Date((Math.floor(now / 86400000) + 1) * 86400000).toISOString()
        }
      : null
  }
}

function statusHandler (config, sessions, waiting, limits) {
  let body
  let meterFailed
  let expires = 0
  return (req, res) => {
    if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405, { Allow: 'GET, HEAD' }).end()
    const now = Date.now()
    if (now >= expires || meterFailed !== limits?.failed) {
      meterFailed = limits?.failed
      body = JSON.stringify(snapshot(config, sessions.size, waiting.size, now, meterFailed))
      expires = now + 2000
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=0, s-maxage=10, must-revalidate',
      'Access-Control-Allow-Origin': '*',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': Buffer.byteLength(body)
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
}

module.exports = { statusHandler, monitorRelay, snapshot }
