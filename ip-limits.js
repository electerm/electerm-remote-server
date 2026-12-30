const { isIP } = require('node:net')
const { createHash } = require('node:crypto')
const ipaddr = require('ipaddr.js')

const minute = 60000
const hour = 60 * minute
const day = 24 * hour

function ipConfiguration (env) {
  function value (key, fallback, max = 1000000) {
    const n = Number(env[key] ?? fallback)
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw Error('Invalid ' + key)
    return n
  }
  const header = (env.CLIENT_IP_HEADER || 'x-forwarded-for').toLowerCase()
  if (!['x-forwarded-for', 'x-real-ip', 'cf-connecting-ip'].includes(header)) throw Error('Invalid CLIENT_IP_HEADER')
  const proxies = (env.TRUSTED_PROXIES || '').split(',').filter(Boolean).map(item => {
    const [address, bits, ...extra] = item.trim().split('/')
    const ip = parse(address)
    const max = ip?.kind() === 'ipv4' ? 32 : 128
    if (!ip || extra.length || (bits !== undefined && (!/^[1-9]\d*$/.test(bits) || Number(bits) > max))) {
      throw Error('Invalid TRUSTED_PROXIES')
    }
    return [ip, Number(bits ?? max)]
  })
  return {
    header,
    proxies,
    prefix: value('IPV6_PREFIX', 64, 128),
    connections: value('IP_MAX_CONNECTIONS', 8),
    rate: value('IP_CONNECTIONS_PER_MINUTE', 20),
    waiting: value('IP_MAX_WAITING', 3),
    sessions: value('IP_MAX_SESSIONS', 2),
    pairs: value('IP_PAIRS_PER_HOUR', 10),
    minutes: value('IP_DAILY_MINUTES', 60),
    failures: value('IP_FAILURES_PER_MINUTE', 5),
    cooldown: value('IP_COOLDOWN_SECONDS', 60, 86400),
    tracked: value('IP_MAX_TRACKED', 50000),
    file: env.IP_USAGE_FILE
  }
}

function parse (s) {
  if (typeof s !== 'string' || !isIP(s) || s.includes('%')) return
  return ipaddr.process(s)
}

function clientKey (req, config) {
  let ip = parse(req.socket.remoteAddress)
  const trusted = () => config.proxies.some(([network, bits]) =>
    ip.kind() === network.kind() && ip.match(network, bits))
  if (ip && trusted()) {
    const raw = req.headers[config.header]
    if (!raw) return
    // Walk from the directly connected proxy. Never skip an untrusted hop.
    const chain = config.header === 'x-forwarded-for' ? raw.split(',') : [raw]
    while (chain.length && ip && trusted()) ip = parse(chain.pop().trim())
  }
  if (!ip) return
  if (ip.kind() === 'ipv4') return ip.toString()
  return ipaddr.IPv6.networkAddressFromCIDR(ip.toString() + '/' + config.prefix).toString()
}

function remaining (pair, since) {
  const elapsed = pair.startedAt == null ? 0 : Math.max(0, since - pair.startedAt)
  return Math.max(0, pair.seconds * 1000 - elapsed)
}

// Persist daily charges only. Reserve the lease before issuing credentials so
// a crash cannot grant extra minutes. A normal close returns unused time.
function journal (file, today) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE IF NOT EXISTS ip_usage (id TEXT PRIMARY KEY, day INTEGER, ms INTEGER)')
  const get = db.prepare('SELECT ms FROM ip_usage WHERE id = ?')
  const put = db.prepare('INSERT OR REPLACE INTO ip_usage VALUES (?, ?, ?)')
  // At startup no live session can extend into tomorrow. While running, keep
  // tomorrow's reservations even when the midnight sweep runs late.
  db.prepare('DELETE FROM ip_usage WHERE day != ?').run(today)
  const prune = db.prepare('DELETE FROM ip_usage WHERE day < ?')
  const remove = db.prepare('DELETE FROM ip_usage WHERE id = ?')
  const id = (key, date) => createHash('sha256').update(date + '/' + key).digest('hex')
  function write (key, date, ms) {
    const result = put.run(id(key, date), date, ms)
    if (result.changes !== 1) throw Error('Missing IP usage update')
  }
  return {
    load: (key, date) => get.get(id(key, date))?.ms || 0,
    save (groups, extra) {
      // Charge both sides together. A rejected pair must not leave a partial
      // reservation in the journal, even if writing the second row fails.
      db.exec('BEGIN IMMEDIATE')
      try {
        for (const entry of groups) {
          write(entry.key, entry.date, entry.used + extra)
          const tomorrow = entry.date + 1
          let carry = 0
          for (const pair of entry.leases) {
            if (pair.startedAt != null) carry += remaining(pair, tomorrow * day)
          }
          if (carry) write(entry.key, tomorrow, carry)
          else remove.run(id(entry.key, tomorrow))
        }
        db.exec('COMMIT')
      } catch (error) {
        // SQLite can already have rolled back on I/O failure.
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
    },
    prune: date => prune.run(date),
    close: () => db.close()
  }
}

function trim (list, cutoff) {
  while (list.length && list[0] <= cutoff) list.shift()
}

function ipLimits (config, record, now = Date.now) {
  const entries = new Map()
  let date = Math.floor(now() / day)
  const db = config.file ? journal(config.file, date) : null
  let failed = false

  function fail () {
    if (!failed) console.error('IP usage journal unavailable. New pairs blocked until restart.')
    failed = true
  }

  function persist (groups, extra = 0) {
    if (!db || failed) return
    try {
      db.save(groups, extra)
    } catch {
      fail()
    }
  }

  function advance (entry, time) {
    const today = Math.floor(time / day)
    if (entry.date !== today) {
      entry.date = today
      entry.used = 0
      for (const pair of entry.leases) entry.used += remaining(pair, today * day)
      if (entry.used) persist([entry])
    }
    trim(entry.hits, time - minute)
    trim(entry.errors, time - minute)
    trim(entry.pairs, time - hour)
  }

  function sweep () {
    const time = now()
    if (date !== Math.floor(time / day)) {
      date = Math.floor(time / day)
      try { db?.prune(date) } catch { fail() }
    }
    for (const [key, e] of entries) {
      advance(e, time)
      if (!e.open && !e.leases.size && !e.waiting && !e.hits.length && !e.pairs.length &&
          !e.errors.length && time >= e.until && (db || !e.used)) entries.delete(key)
    }
  }

  function connect (req, done) {
    const time = now()
    function reject (reason, kind = 'rate', retry = 60) {
      record(reason)
      done(false, 429, 'Too Many Requests', {
        'X-Electerm-Limit': kind === 'connections' ? 'connections:' + config.connections : 'rate:' + config.rate,
        'Retry-After': Math.max(1, Math.ceil(retry)),
        'Cache-Control': 'no-store'
      })
    }
    const key = clientKey(req, config)
    if (!key) return done(false, 400)
    let e = entries.get(key)
    if (!e) {
      if (entries.size >= config.tracked) return reject('tracked')
      const today = Math.floor(time / day)
      let used
      try {
        used = db?.load(key, today) || 0
      } catch {
        fail()
        return done(false, 503)
      }
      e = { key, date: today, used, hits: [], errors: [], pairs: [], leases: new Set(), open: 0, waiting: 0, until: 0 }
      entries.set(key, e)
    }
    advance(e, time)
    if (e.until > time) return reject('cooldown', 'rate', (e.until - time) / 1000)
    if (e.hits.length >= config.rate) return reject('rate', 'rate', (e.hits[0] + minute - time) / 1000)
    e.hits.push(time)
    if (e.open >= config.connections) return reject('connections', 'connections')
    e.open++
    req.socket.once('close', () => { e.open-- })
    req.ipEntry = e
    done(true)
  }

  function abnormal (e) {
    record('abnormal')
    const time = now()
    trim(e.errors, time - minute)
    if (time < e.until) return
    e.errors.push(time)
    if (e.errors.length >= config.failures) {
      e.until = time + config.cooldown * 1000
      e.errors.length = 0
    }
  }

  function denied (reason, detail = 'connections') {
    record(reason)
    return [4429, detail]
  }

  function check (e, time) {
    advance(e, time)
    if (failed) return [4503, 'meter']
    if (e.until > time) return denied('blocked')
    if (e.pairs.length >= config.pairs) return denied('pairs')
    if (e.used + 1000 > config.minutes * minute) return denied('minutes')
  }

  function wait (e) {
    if (e.waiting >= config.waiting) return denied('waiting', 'waiting:' + config.waiting)
    return check(e, now())
  }

  function reserve (pair, seconds) {
    const time = now()
    // A host and viewer behind one NAT use two sockets but only one lease.
    const groups = new Set(pair.clients.map(client => client.ipEntry))
    for (const e of groups) {
      if (e.leases.size >= config.sessions) return denied('sessions', 'sessions:' + config.sessions)
      const error = check(e, time)
      if (error) return error
      seconds = Math.min(seconds, Math.floor((config.minutes * minute - e.used) / 1000))
    }
    persist(groups, seconds * 1000)
    if (failed) return [4503, 'meter']
    pair.seconds = seconds
    pair.groups = groups
    for (const e of groups) {
      e.pairs.push(time)
      e.leases.add(pair)
      e.used += seconds * 1000
    }
  }

  function start (pair) {
    const time = now()
    for (const e of pair.groups) advance(e, time)
    pair.startedAt = time
    // The negotiated lease lasts at most 24 hours. Its next-day portion
    // becomes known only after both peers acknowledge the control channel.
    if (time % day + pair.seconds * 1000 > day) persist(pair.groups)
    if (failed) return [4503, 'meter']
  }

  function release (pair) {
    const time = now()
    for (const e of pair.groups) {
      advance(e, time)
      if (!e.leases.delete(pair)) continue
      e.used = Math.max(0, e.used - remaining(pair, time))
    }
    persist(pair.groups)
  }

  let timer = setInterval(sweep, minute).unref()
  function close () {
    if (!timer) return
    clearInterval(timer)
    timer = null
    db?.close()
  }
  return { connect, abnormal, wait, reserve, start, release, sweep, close, get failed () { return failed } }
}

module.exports = { ipConfiguration, clientKey, ipLimits }
