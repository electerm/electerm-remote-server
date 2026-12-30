const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { WebSocket } = require('ws')
const { createBroker, configuration } = require('../server')
const { ipConfiguration, ipLimits, clientKey } = require('../ip-limits')
const { egressHistory } = require('../admin')
const sqlite = process.getBuiltinModule?.('node:sqlite')

const hostIP = '192.0.2.1'
const viewerIP = '192.0.2.2'

test('defaults, validation and environment overrides', () => {
  const ip = configuration({}).ip
  assert.deepEqual(ip, {
    connections: 8,
    rate: 20,
    waiting: 3,
    sessions: 2,
    pairs: 10,
    minutes: 60,
    failures: 5,
    cooldown: 60,
    tracked: 50000,
    prefix: 64,
    proxies: [],
    header: 'x-forwarded-for',
    file: undefined
  })
  for (const key of ['IP_MAX_CONNECTIONS', 'IP_CONNECTIONS_PER_MINUTE', 'IP_MAX_WAITING',
    'IP_MAX_SESSIONS', 'IP_PAIRS_PER_HOUR', 'IP_DAILY_MINUTES', 'IP_FAILURES_PER_MINUTE',
    'IP_COOLDOWN_SECONDS', 'IP_MAX_TRACKED', 'IPV6_PREFIX']) {
    for (const bad of ['0', '-5', '2.5', '']) assert.throws(() => ipConfiguration({ [key]: bad }), new RegExp(key))
    assert.notDeepEqual(ipConfiguration({ [key]: '7' }), ip)
  }
  assert.throws(() => ipConfiguration({ IPV6_PREFIX: '129' }))
  assert.throws(() => ipConfiguration({ CLIENT_IP_HEADER: 'random' }))
  for (const bad of ['invalid', '0.0.0.0/0', '::/129', '127.0.0.1/33', '192.168.1.1/24/5']) {
    assert.throws(() => ipConfiguration({ TRUSTED_PROXIES: bad }))
  }
})

test('trusted proxy chain and mapped IPv4 use one canonical key, IPv6 aggregates by prefix', () => {
  function key (remoteAddress, headers = {}, env = {}) {
    return clientKey({ socket: { remoteAddress }, headers }, ipConfiguration(env))
  }
  const chain = { 'x-forwarded-for': '192.0.2.123, 192.0.2.2, 10.0.0.2' }
  const proxies = { TRUSTED_PROXIES: '127.0.0.1,10.0.0.0/8,::1' }
  assert.equal(key('::ffff:c000:201', chain), hostIP)
  assert.equal(key(hostIP, chain, proxies), hostIP)
  assert.equal(key('::ffff:127.0.0.1', chain, proxies), viewerIP)
  assert.equal(key('::1', chain, proxies), viewerIP)
  assert.equal(key('127.0.0.1', {}, proxies), undefined)
  assert.equal(key('127.0.0.1', { 'x-forwarded-for': 'bad' }, proxies), undefined)
  const cf = { ...proxies, CLIENT_IP_HEADER: 'CF-Connecting-IP' }
  assert.equal(key('127.0.0.1', { 'cf-connecting-ip': viewerIP }, cf), viewerIP)
  assert.equal(key('127.0.0.1', { 'cf-connecting-ip': hostIP + ',' + viewerIP }, cf), undefined)
  assert.equal(key('2001:db8:0:4::1'), key('2001:DB8:0:4:ffff::2'))
  assert.notEqual(key('2001:db8:0:4::1'), key('2001:db8:0:5::1'))
  assert.equal(key('2001:db8:0:4::1', {}, { IPV6_PREFIX: '128' }), '2001:db8:0:4::1')
})

function clockFixture (t, env = {}, start = Date.UTC(2026, 4, 1, 10)) {
  let time = start
  const counters = []
  const limits = ipLimits(ipConfiguration(env), k => counters.push(k), () => time)
  t.after(() => limits.close())
  function connect (remoteAddress) {
    const socket = Object.assign(new EventEmitter(), { remoteAddress })
    const req = { socket }
    let code
    limits.connect(req, (ok, status) => { code = ok ? 101 : status })
    return { ipEntry: req.ipEntry, code, close: () => socket.emit('close') }
  }
  return { limits, connect, counters, tick (ms) { time += ms }, now: () => time }
}

test('connection rate slides, failures cool down and idle entries leave the bounded table', t => {
  const { limits, connect, counters, tick } = clockFixture(t, {
    IP_CONNECTIONS_PER_MINUTE: '2', IP_MAX_TRACKED: '1', IP_FAILURES_PER_MINUTE: '2', IP_COOLDOWN_SECONDS: '70'
  })
  const a = connect(hostIP)
  limits.abnormal(a.ipEntry)
  a.close()
  tick(30000)
  const b = connect(hostIP)
  assert.equal(b.code, 101)
  assert.equal(connect(hostIP).code, 429)
  limits.abnormal(b.ipEntry)
  b.close()
  tick(60000)
  assert.equal(connect(hostIP).code, 429)
  assert.equal(connect(viewerIP).code, 429)
  tick(10000)
  assert.equal(connect(hostIP).code, 101)
  assert.deepEqual(counters, ['abnormal', 'rate', 'abnormal', 'cooldown', 'tracked'])
  const other = clockFixture(t, { IP_MAX_TRACKED: '1' })
  other.connect(hostIP).close()
  other.tick(60000)
  other.limits.sweep()
  assert.equal(other.connect(viewerIP).code, 101)
})

test('same-IP pair charged once, parallel reservations shorten leases and hourly charges are final', t => {
  const { connect, limits, tick, counters } = clockFixture(t, {
    IP_PAIRS_PER_HOUR: '3', IP_DAILY_MINUTES: '1'
  })
  const a = connect(hostIP)
  const b = connect('::ffff:' + hostIP)
  const c = connect(viewerIP)
  const first = { clients: [a, b] }
  const second = { clients: [a, c] }
  const third = { clients: [c, b] }
  assert.equal(limits.reserve(first, 40), undefined)
  assert.equal(first.seconds, 40)
  assert.equal(limits.reserve(second, 40), undefined)
  assert.equal(second.seconds, 20)
  assert.deepEqual(limits.reserve(third, 30), [4429, 'sessions:2'])
  assert.equal(c.ipEntry.pairs.length, 1)
  limits.release(second)
  limits.start(first)
  tick(10001)
  limits.release(first)
  assert.equal(limits.reserve(third, 300), undefined)
  assert.equal(third.seconds, 49)
  limits.release(third)
  assert.deepEqual(limits.reserve(first, 60), [4429, 'connections'])
  assert.equal(counters.at(-1), 'pairs')
  tick(3600000)
  assert.equal(limits.reserve(first, 60), undefined)
  assert.equal(first.seconds, 49)
  limits.start(first)
  tick(49000)
  limits.release(first)
  assert.deepEqual(limits.wait(a.ipEntry), [4429, 'connections'])
  assert.equal(counters.at(-1), 'minutes')
})

test('midnight carries only the remaining lease and charges setup separately from connected time', t => {
  const { limits, connect, tick } = clockFixture(t, { IP_DAILY_MINUTES: '1' }, Date.UTC(2026, 4, 1, 23, 59, 40))
  const pair = { clients: [connect(hostIP), connect(viewerIP)] }
  limits.reserve(pair, 60)
  tick(5000)
  limits.start(pair)
  tick(20000)
  const next = { clients: pair.clients }
  limits.reserve(next, 60)
  assert.equal(next.seconds, 15)
  limits.release(pair)
  limits.release(next)
  limits.reserve(next, 60)
  assert.equal(next.seconds, 55)
})

function temporary (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'electerm-ip-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return path.join(dir, 'usage.sqlite')
}

test('optional SQLite journal restores daily usage after a restart and expires at midnight', { skip: !sqlite }, t => {
  const file = temporary(t)
  const cfg = ipConfiguration({ IP_USAGE_FILE: file, IP_DAILY_MINUTES: '1' })
  let now = Date.UTC(2026, 0, 1)
  function restart () {
    const limits = ipLimits(cfg, () => {}, () => now)
    const req = { socket: Object.assign(new EventEmitter(), { remoteAddress: hostIP }) }
    limits.connect(req, ok => assert.equal(ok, true))
    const pair = { clients: [req, req] }
    assert.equal(limits.reserve(pair, 60), undefined)
    return { pair, limits }
  }
  const first = restart()
  first.limits.start(first.pair)
  now += 15000
  first.limits.release(first.pair)
  first.limits.close()
  const second = restart()
  assert.equal(second.pair.seconds, 45)
  second.limits.close()
  assert.ok(!fs.readFileSync(file).includes(hostIP))
  now += 86400000
  const third = restart()
  assert.equal(third.pair.seconds, 60)
  third.limits.close()
})

test('a failed two-group reservation does not charge either endpoint after restart', { skip: !sqlite }, t => {
  const file = temporary(t)
  const env = { IP_USAGE_FILE: file, IP_DAILY_MINUTES: '1' }
  const first = clockFixture(t, env)
  const db = new sqlite.DatabaseSync(file)
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER fail_second BEFORE INSERT ON ip_usage
    WHEN (SELECT count(*) FROM ip_usage) = 1
    BEGIN SELECT RAISE(ABORT, 'second write failed'); END`)
  const pair = { clients: [first.connect(hostIP), first.connect(viewerIP)] }
  assert.deepEqual(first.limits.reserve(pair, 60), [4503, 'meter'])
  assert.equal(db.prepare('SELECT count(*) AS n FROM ip_usage').get().n, 0)
  for (const { ipEntry } of pair.clients) {
    assert.equal(ipEntry.pairs.length, 0)
    assert.equal(ipEntry.leases.size, 0)
    assert.equal(ipEntry.used, 0)
  }
  db.exec('DROP TRIGGER fail_second')
  const retry = clockFixture(t, env)
  const next = { clients: [retry.connect(hostIP), retry.connect(viewerIP)] }
  assert.equal(retry.limits.reserve(next, 60), undefined)
  assert.equal(next.seconds, 60)
})

test('persistent charges survive a crash after midnight before the next sweep', { skip: !sqlite }, t => {
  const midnight = Date.UTC(2026, 4, 2)
  const env = { IP_USAGE_FILE: temporary(t), IP_DAILY_MINUTES: '1' }
  const before = clockFixture(t, env, midnight - 10000)
  const pair = { clients: [before.connect(hostIP), before.connect(viewerIP)] }
  before.limits.reserve(pair, 60)
  before.limits.start(pair)
  before.tick(45000)
  before.limits.close()
  const after = clockFixture(t, env, before.now())
  const next = { clients: [after.connect(hostIP), after.connect(viewerIP)] }
  after.limits.reserve(next, 60)
  // The full last 50 seconds were reserved for the new day before the crash.
  assert.equal(next.seconds, 10)
})

test('ending a crossing lease before midnight leaves no charge for the next day', { skip: !sqlite }, t => {
  const midnight = Date.UTC(2026, 4, 2)
  const env = { IP_USAGE_FILE: temporary(t), IP_DAILY_MINUTES: '1' }
  const before = clockFixture(t, env, midnight - 10000)
  const pair = { clients: [before.connect(hostIP), before.connect(viewerIP)] }
  before.limits.reserve(pair, 60)
  before.limits.start(pair)
  before.tick(5000)
  before.limits.release(pair)
  before.limits.close()
  const after = clockFixture(t, env, midnight + 1000)
  const next = { clients: [after.connect(hostIP), after.connect(viewerIP)] }
  after.limits.reserve(next, 60)
  assert.equal(next.seconds, 60)
})

test('egress chart skips invalid or reset samples and keeps only 15 intervals', t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const usageFile = temporary(t)
  function report (used) {
    const timestamp = Date.now()
    fs.writeFileSync(usageFile, JSON.stringify({ timestamp, day: new Date(timestamp).toISOString().slice(0, 10), used, bytes: 1e9 }))
  }
  report(30)
  const history = egressHistory({ usageFile, dailyGB: 1 })
  t.after(history.close)
  for (const used of [95, 5, -1, 30, 50]) {
    report(used)
    t.mock.timers.tick(60000)
  }
  assert.deepEqual(history.samples.map(s => s.bytes), [65, null, null, null, 20])
  for (let i = 0; i < 20; i++) t.mock.timers.tick(60000)
  assert.equal(history.samples.length, 15)
})

async function broker (t, env) {
  const token = 'a'.repeat(32)
  const config = configuration({
    TRUSTED_PROXIES: '127.0.0.1', ADMIN_TOKEN: token, ...env
  })
  const server = createBroker(config)
  t.after(() => server.shutdown())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = '127.0.0.1:' + server.address().port
  const get = async path => (await fetch('http://' + base + path, { headers: { authorization: 'Bearer ' + token } })).json()
  async function connect (ip) {
    const ws = new WebSocket('ws://' + base + '/v1', { headers: { 'x-forwarded-for': ip } })
    const result = await new Promise((resolve, reject) => {
      ws.once('error', reject)
      ws.once('unexpected-response', (_, res) => {
        res.resume()
        resolve({ status: res.statusCode, limit: res.headers['x-electerm-limit'] })
      })
      ws.once('open', () => resolve(null))
    })
    if (result) return result
    const closed = once(ws, 'close').then(([code, reason]) => ({ code, reason: reason.toString() }))
    const read = () => once(ws, 'message').then(([data]) => JSON.parse(data))
    function send (type, room) {
      const response = Promise.race([read(), closed])
      ws.send(JSON.stringify({ type, room }))
      return response
    }
    return { ws, read, send, closed }
  }
  return { connect, get }
}

test('journal failure overrides cached availability and is visible in admin and public status', { skip: !sqlite }, async t => {
  const usage = temporary(t)
  const meter = temporary(t)
  const timestamp = Date.now()
  fs.writeFileSync(meter, JSON.stringify({
    timestamp, day: new Date(timestamp).toISOString().slice(0, 10), used: 0, bytes: 1e9
  }))
  const { connect, get } = await broker(t, { IP_USAGE_FILE: usage, MAX_DAILY_GB: '1', DAILY_USAGE_FILE: meter })
  const db = new sqlite.DatabaseSync(usage)
  t.after(() => db.close())
  db.exec(`CREATE TRIGGER fail_save BEFORE INSERT ON ip_usage
    BEGIN SELECT RAISE(ABORT, 'write failed'); END`)
  const h = await connect(hostIP)
  const { room } = await h.send('host')
  assert.equal((await get('/api/status')).status, 'operational')
  assert.deepEqual(await (await connect(viewerIP)).send('join', room), { code: 4503, reason: 'meter' })
  for (const path of ['/api/status', '/admin/data']) {
    const report = await get(path)
    assert.equal(report.journalFailed, path === '/admin/data' ? true : undefined)
    assert.equal(report.status, 'meter_unavailable')
    assert.equal(report.traffic.usedBytes, null)
    assert.equal(report.sessions.active, 0)
  }
})

test('legacy upgrade headers distinguish connection and rate limits and release slots after close', async t => {
  const { connect } = await broker(t, { IP_MAX_CONNECTIONS: '1', IP_CONNECTIONS_PER_MINUTE: '3' })
  const first = await connect(hostIP)
  assert.deepEqual(await connect(hostIP), { status: 429, limit: 'connections:1' })
  first.ws.close()
  await first.closed
  const retry = await connect(hostIP)
  assert.equal((await retry.send('host')).type, 'waiting')
  assert.deepEqual(await connect(hostIP), { status: 429, limit: 'rate:3' })
  assert.equal((await connect('bad')).status, 400)
  assert.equal((await (await connect(viewerIP)).send('host')).type, 'waiting')
})

test('waiting and pairing limits keep rejected invitations usable, charge both sides and stay private', async t => {
  const { connect, get } = await broker(t, {
    IP_MAX_WAITING: '1',
    IP_MAX_SESSIONS: '1',
    IP_PAIRS_PER_HOUR: '1',
    IP_DAILY_MINUTES: '1',
    TURN_URLS: 'turn:test.example:3478',
    TURN_SECRET: 's'.repeat(32)
  })
  const h = await connect(hostIP)
  const { room } = await h.send('host')
  assert.deepEqual(await (await connect(hostIP)).send('host'), { code: 4429, reason: 'waiting:1' })
  const h2 = await connect('192.0.2.3')
  const second = await h2.send('host')
  const viewer = await connect(viewerIP)
  const paired = await viewer.send('join', room)
  assert.equal(paired.type, 'paired')
  assert.equal(paired.seconds, 60)
  const expiry = Number(paired.iceServers[1].username.split(':')[0])
  assert.ok(Math.abs(expiry - Date.now() / 1000 - 120) <= 2)
  const start = h.send('active')
  assert.equal((await viewer.send('active')).type, 'started')
  await start
  const { pairs: [p] } = await get('/admin/data')
  assert.equal(p.expiresAt - p.startedAt, 60000)
  const join = async ip => (await connect(ip)).send('join', second.room)
  assert.deepEqual(await join(viewerIP), { code: 4429, reason: 'sessions:1' })
  viewer.ws.close()
  await h.closed
  for (const ip of [viewerIP, hostIP]) {
    assert.deepEqual(await join(ip), { code: 4429, reason: 'connections' })
  }
  assert.equal((await join('192.0.2.4')).type, 'paired')
  const report = await get('/admin/data')
  assert.equal(report.admission.waiting, 1)
  assert.equal(report.admission.sessions, 1)
  assert.equal(report.admission.pairs, 2)
  assert.equal(report.egress, null)
  assert.doesNotMatch(JSON.stringify(report), /192\.0\.2\./)
  assert.doesNotMatch(JSON.stringify(await get('/api/status')), /admission|egress|abnormal/)
})

test('only the sender of malformed signaling is cooled down, hourly charge survives failed setup', async t => {
  const { connect, get } = await broker(t, { IP_FAILURES_PER_MINUTE: '1', IP_PAIRS_PER_HOUR: '1' })
  const host = await connect(hostIP)
  const { room } = await host.send('host')
  const viewer = await connect(viewerIP)
  await viewer.send('join', room)
  await viewer.send('invalid')
  await host.closed
  assert.equal((await connect(viewerIP)).status, 429)
  assert.deepEqual(await (await connect(hostIP)).send('host'), { code: 4429, reason: 'connections' })
  const { admission } = await get('/admin/data')
  assert.equal(admission.abnormal, 1)
  assert.equal(admission.cooldown, 1)
  assert.equal(admission.pairs, 1)
})

test('custom wrappers using the previous config shape get the default IP policy', async t => {
  const config = configuration({})
  delete config.ip
  const server = createBroker(config)
  t.after(() => server.shutdown())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/v1')
  await once(ws, 'open')
  ws.send(JSON.stringify({ type: 'host' }))
  assert.equal(JSON.parse((await once(ws, 'message'))[0]).type, 'waiting')
  ws.close()
  await once(ws, 'close')
})

test('WebSocket receiver errors count once while ordinary disconnects do not', async t => {
  const { connect, get } = await broker(t, { IP_FAILURES_PER_MINUTE: '1' })
  const normal = await connect(hostIP)
  normal.ws.close()
  await normal.closed
  const invalid = await connect(hostIP)
  invalid.ws.send(Buffer.from([0xff]), { binary: false })
  assert.equal((await invalid.closed).code, 1007)
  assert.equal((await connect(hostIP)).status, 429)
  const { admission } = await get('/admin/data')
  assert.equal(admission.abnormal, 1)
  assert.equal(admission.cooldown, 1)
})

for (const sameSender of [false, true]) {
  test('signaling budget charges only a sender exceeding the limit alone · same sender ' + sameSender, async t => {
    const { connect, get } = await broker(t, { IP_FAILURES_PER_MINUTE: '1' })
    const host = await connect(hostIP)
    const { room } = await host.send('host')
    const viewer = await connect(viewerIP)
    const ready = host.read()
    await viewer.send('join', room)
    await ready
    for (let i = 0; i < 4; i++) {
      const received = once(viewer.ws, 'message')
      host.ws.send(Buffer.alloc(128 * 1024))
      await received
    }
    const sender = sameSender ? host : viewer
    sender.ws.send(Buffer.from('reply'))
    assert.deepEqual(await viewer.closed, { code: 4400, reason: 'bytes:512' })
    await host.closed
    assert.equal((await get('/admin/data')).admission.abnormal, sameSender ? 1 : 0)
    assert.equal((await (await connect(viewerIP)).send('host')).type, 'waiting')
    if (sameSender) assert.equal((await connect(hostIP)).status, 429)
  })
}

test('TURN rate helper updates exactly one directive in an owned file and validates before writing', { skip: !process.getuid }, t => {
  const { applyRate } = require('../deploy/turn-rate')
  const file = temporary(t)
  const original = '# max-bps=12\nmax-bps=1250000\ntotal-quota=60\n'
  fs.writeFileSync(file, original)
  for (const bad of [undefined, '0', '-1', '0.5', 'NaN']) assert.throws(() => applyRate(file, bad))
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.equal(applyRate(file, '5'), true)
  assert.equal(fs.readFileSync(file, 'utf8'), original.replace('1250000', '625000'))
  assert.equal(applyRate(file, '5'), false)
  fs.appendFileSync(file, 'max-bps=5\n')
  assert.throws(() => applyRate(file, '10'))
})
