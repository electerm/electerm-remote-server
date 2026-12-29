const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { WebSocket } = require('ws')
const { configuration, iceServers, createBroker } = require('../server')

async function fixture (t, options = {}) {
  const server = createBroker({ ...configuration({ MAX_SESSIONS: '1', STUN_URL: '' }), ...options })
  t.after(() => server.shutdown())
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = '127.0.0.1:' + server.address().port
  async function connect (room, notices = true) {
    const ws = new WebSocket('ws://' + address + '/v1')
    const closed = once(ws, 'close').then(([code]) => code)
    const send = type => ws.send(JSON.stringify({ type, room, notices }))
    const read = () => once(ws, 'message').then(([data]) => JSON.parse(data))
    await once(ws, 'open')
    const first = Promise.race([closed, read()])
    send(room ? 'join' : 'host')
    return { ws, first, closed, send, read }
  }
  async function host () {
    const client = await connect()
    const { type, room } = await client.first
    assert.equal(type, 'waiting')
    assert.match(room, /^[a-f0-9]{32}$/)
    return { ...client, room }
  }
  const counts = async () => (await fetch('http://' + address + '/healthz')).json()
  return { host, connect, counts, server }
}

test('only one simultaneous join wins, full does not consume waiting invitations', async t => {
  const { host, connect, counts } = await fixture(t)
  const hosts = await Promise.all([host(), host()])
  const viewers = await Promise.all(hosts.map(h => connect(h.room)))
  const messages = await Promise.all(viewers.map(v => v.first))
  const rejected = messages.indexOf(4429)
  assert.ok(rejected >= 0)
  assert.equal(messages[1 - rejected].type, 'paired')
  assert.deepEqual(await counts(), { active: 1, waiting: 1, capacity: 1 })
  assert.equal(await (await connect()).first, 4429)
  const data = once(hosts[1 - rejected].ws, 'message')
  viewers[1 - rejected].ws.send(Buffer.from([12, 34]))
  assert.deepEqual(await data, [Buffer.from([12, 34]), true])
  viewers[1 - rejected].ws.close()
  assert.equal(await hosts[1 - rejected].closed, 4410)
  assert.equal(await (await connect(hosts[1 - rejected].room)).first, 4404)
  assert.equal((await (await connect(hosts[rejected].room)).first).type, 'paired')
})

test('session clock starts on both confirmations and expires both sockets', async t => {
  const { host, connect, counts } = await fixture(t, { seconds: 1 })
  const h = await host()
  const v = await connect(h.room)
  assert.equal((await v.first).seconds, 1)
  const started = h.read()
  h.send('active')
  await new Promise(resolve => setTimeout(resolve, 1050))
  assert.equal((await counts()).active, 1)
  v.send('active')
  assert.equal((await started).type, 'started')
  assert.deepEqual(await Promise.all([h.closed, v.closed]), [4401, 4401])
  assert.equal((await counts()).active, 0)
})

test('abandoned setup and unclaimed invitations expire independently', async t => {
  const { host, connect, counts } = await fixture(t, { waitSeconds: 1, setupSeconds: 1, waiting: 2 })
  const h = await host()
  const idle = await host()
  assert.equal(await (await connect()).first, 4429)
  const v = await connect(h.room)
  assert.deepEqual(await Promise.all([idle.closed, h.closed, v.closed]), [4408, 4408, 4408])
  assert.equal((await counts()).waiting, 0)
})

test('a client cannot extend a lease by repeating active', async t => {
  const { host, connect } = await fixture(t)
  const h = await host()
  const v = await connect(h.room)
  await v.first
  v.send('active')
  v.send('active')
  assert.equal(await h.closed, 4400)
})

test('official defaults, configuration checks and per-peer coturn credentials', () => {
  assert.equal(configuration({}).seconds, 300)
  assert.equal(configuration({}).capacity, 10)
  assert.throws(() => configuration({ MAX_SESSIONS: '0' }))
  assert.throws(() => configuration({ SESSION_SECONDS: '-1' }))
  assert.throws(() => configuration({ TURN_URLS: 'turn:t.test:3478' }))
  const config = configuration({ TURN_URLS: 'turn:t.test:3478,turns:t.test:443?transport=tcp', TURN_SECRET: 'x'.repeat(32) })
  const servers = iceServers(config)
  assert.equal(servers[1].urls.length, 2)
  assert.notEqual(servers[1].username, iceServers(config)[1].username)
  assert.ok(!JSON.stringify(servers).includes(config.secret))
})

test('daily quota ends both peers and waiting invitations, rejects new joins and resets', async t => {
  const fs = require('node:fs')
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'quota-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const usageFile = dir + '/quota.json'
  const bytes = 20e9
  const report = used => fs.writeFileSync(usageFile, JSON.stringify({
    day: new Date().toISOString().slice(0, 10), timestamp: Date.now(), used, bytes
  }))
  report(bytes - 1)
  const { host, connect, counts } = await fixture(t, { dailyGB: 20, usageFile })
  const waiting = await host()
  const h = await host()
  const v = await connect(h.room)
  await v.first
  const started = h.read()
  h.send('active')
  v.send('active')
  await started
  const closed = [h, v, waiting].map(async c => {
    const [code, reason] = await once(c.ws, 'close')
    assert.equal(code, 4420)
    assert.equal(reason.toString(), 'daily:20')
  })
  report(bytes)
  await Promise.all(closed)
  assert.deepEqual(await counts(), { active: 0, capacity: 1, waiting: 0 })
  assert.equal(await (await connect()).first, 4420)
  assert.equal(await (await connect(h.room)).first, 4420)
  report(0)
  const fresh = await host()
  assert.equal((await (await connect(fresh.room)).first).type, 'paired')
})

test('invalid traffic reports fail closed without claiming the daily cap was reached', async t => {
  for (const value of ['0', '-1', '1.1', '20G', ' ']) assert.throws(() => configuration({ MAX_DAILY_GB: value }))
  const fs = require('node:fs')
  const dir = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'quota-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const { dailyLimit } = require('../daily')
  const config = configuration({ MAX_DAILY_GB: '20', DAILY_USAGE_FILE: dir + '/quota.json' })
  assert.equal(dailyLimit(configuration({})), null)
  assert.deepEqual(dailyLimit(config), [4503, 'meter'])
  const now = Date.UTC(2026, 11, 29, 0, 0, 1)
  const report = overrides => {
    fs.writeFileSync(config.usageFile, JSON.stringify({
      day: '2026-12-29', used: 0, bytes: 20e9, timestamp: now, ...overrides
    }))
    return dailyLimit(config, now)
  }
  for (const bad of [{ bytes: 21e9 }, { used: -1 }, { used: '200' }, { day: '2026-12-25' },
    { timestamp: now + 60000 }, { timestamp: now - 12000, day: '2026-12-28' }]) {
    assert.deepEqual(report(bad), [4503, 'meter'])
  }
  assert.deepEqual(report({ timestamp: now - 2000, day: '2026-12-28', used: 20e9 }), [4420, 'daily:20'])
  assert.equal(report({}), null)
  fs.writeFileSync(config.usageFile, 'invalid')
  const { connect } = await fixture(t, config)
  assert.equal(await (await connect()).first, 4503)
})

test('a full waiting list has a distinct reason from a full session pool', async t => {
  const { host, connect } = await fixture(t, { waiting: 1 })
  const h = await host()
  async function rejected (expected) {
    const client = await connect()
    const [code, detail] = await once(client.ws, 'close')
    assert.equal(code, 4429)
    assert.equal(detail.toString(), expected)
  }
  await rejected('waiting:1')
  await (await connect(h.room)).first
  await rejected('sessions:1')
})

test('relay notices reach the right pair once, keep it alive and skip legacy peers', async t => {
  const config = configuration({ TURN_SECRET: 's'.repeat(32), TURN_URLS: 'turn:relay.test:3478', TURN_LIMIT_MBPS: '10' })
  const { host, connect, counts, server } = await fixture(t, config)
  const h = await host()
  const v = await connect(h.room, false)
  const user = (await v.first).iceServers.find(s => s.username).username
  const notice = h.read()
  server.reportTurnLimit('unknown', 'relayCapacity')
  server.reportTurnLimit(user, 'bandwidth')
  assert.deepEqual(await notice, { type: 'notice', limit: 'bandwidth', amount: 10 })
  const next = h.read()
  const legacy = v.read()
  server.reportTurnLimit(user, 'bandwidth')
  h.send('active')
  v.send('active')
  assert.equal((await next).type, 'started')
  assert.equal((await legacy).type, 'started')
  assert.equal((await counts()).active, 1)
})

test('static hosts alone can reclaim an address, including after disconnect', async t => {
  const { createHash, randomBytes } = require('node:crypto')
  const { server, connect } = await fixture(t, { capacity: 2 })
  const key = randomBytes(32).toString('hex')
  const room = createHash('sha256').update(key).digest('hex')
  async function listen (key) {
    const ws = new WebSocket('ws://127.0.0.1:' + server.address().port + '/v1')
    await once(ws, 'open')
    const first = Promise.race([
      once(ws, 'message').then(([data]) => JSON.parse(data)),
      once(ws, 'close').then(([code]) => code)
    ])
    ws.send(JSON.stringify({ type: 'host-static', key }))
    return { ws, result: await first }
  }
  assert.equal((await listen('bad')).result, 4400)
  const h = await listen(key)
  assert.deepEqual(h.result, { type: 'waiting', seconds: 300, room })
  assert.equal((await listen(key)).result, 4409)
  const impostor = await listen(room)
  assert.notEqual(impostor.result.room, room)
  const v = await connect(room)
  assert.equal((await v.first).type, 'paired')
  assert.equal(await (await connect(room)).first, 4409)
  assert.equal((await listen(key)).result, 4409)
  const closed = once(h.ws, 'close')
  v.ws.close()
  await closed
  assert.equal(await (await connect(room)).first, 4404)
  assert.equal((await listen(key)).result.room, room)
  assert.equal((await (await connect(room)).first).type, 'paired')
})

test('admin is opt-in and never exposes data through query strings or public status', async t => {
  assert.throws(() => configuration({ ADMIN_TOKEN: 'short' }), /ADMIN_TOKEN/)
  const endpoint = server => 'http://127.0.0.1:' + server.address().port
  const off = await fixture(t)
  for (const path of ['/admin', '/admin/data']) {
    assert.equal((await fetch(endpoint(off.server) + path)).status, 404)
  }
  const token = 'a'.repeat(40)
  const { server } = await fixture(t, configuration({ ADMIN_TOKEN: token }))
  const url = endpoint(server) + '/admin'
  const login = await fetch(url)
  assert.equal(login.status, 200)
  assert.match(login.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.doesNotMatch(await login.text(), new RegExp(token))
  assert.equal((await fetch(url + '/data?token=' + token)).status, 404)
  for (const authorization of ['', 'Bearer ' + 'b'.repeat(40), 'Basic ' + token]) {
    const response = await fetch(url + '/data', { headers: { authorization } })
    assert.equal(response.status, 401)
    assert.match(response.headers.get('cache-control'), /no-store/)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
    assert.equal(await response.text(), '')
  }
  const headers = { authorization: 'Bearer ' + token }
  assert.equal((await fetch(url + '/data', { method: 'POST', headers })).status, 405)
  const response = await fetch(url + '/data', { headers })
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-store/)
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  assert.deepEqual((await response.json()).pairs, [])
})

test('one pair can connect after TURN rejections and leave an anonymous event after disconnect', async t => {
  const token = 'a'.repeat(40)
  const config = configuration({
    ADMIN_TOKEN: token, TURN_SECRET: 's'.repeat(32), TURN_URLS: 'turn:relay.test:3478', TURN_LIMIT_MBPS: '10'
  })
  const { host, connect, server } = await fixture(t, config)
  const base = 'http://127.0.0.1:' + server.address().port
  const report = async () => (await fetch(base + '/admin/data', { headers: { authorization: 'Bearer ' + token } })).json()
  const h = await host()
  const hostIce = h.read()
  const v = await connect(h.room, false)
  const hostTurn = (await hostIce).iceServers.find(s => s.username)
  const viewerTurn = (await v.first).iceServers.find(s => s.username)
  const before = await report()
  assert.equal(before.pairs.length, 1)
  const { id, pairedAt, startedAt, expiresAt } = before.pairs[0]
  assert.equal(startedAt, null)
  assert.equal(expiresAt - pairedAt, config.setupSeconds * 1000)
  const notice = h.read()
  server.reportTurnLimit('unknown', 'allocations')
  server.reportTurnLimit(viewerTurn.username, 'allocations')
  server.reportTurnLimit(viewerTurn.username, 'allocations')
  server.reportTurnLimit(hostTurn.username, 'allocations')
  await notice
  const started = h.read()
  h.send('active')
  v.send('active')
  assert.equal((await started).type, 'started')
  server.reportTurnLimit(hostTurn.username, 'bandwidth')
  const now = await report()
  assert.equal(now.sessions.active, 1)
  assert.equal(now.pairs[0].id, id)
  assert.equal(now.pairs[0].expiresAt - now.pairs[0].startedAt, config.seconds * 1000)
  assert.deepEqual(now.pairs[0].limits, ['allocations', 'bandwidth'])
  assert.equal(now.turn.limitMbps, 10)
  assert.deepEqual(now.events.map(e => [e.id, e.side, e.phase, e.limit]), [
    [id, 'host', 'connected', 'bandwidth'], [id, 'host', 'setup', 'allocations'], [id, 'viewer', 'setup', 'allocations']
  ])
  for (const value of [token, config.secret, h.room, '127.0.0.1', 'relay.test', hostTurn.username, viewerTurn.credential]) {
    assert.equal(JSON.stringify(now).includes(value), false)
  }
  const publicStatus = await (await fetch(base + '/api/status')).text()
  assert.equal(publicStatus.includes(id), false)
  assert.doesNotMatch(publicStatus, /events|pairs|allocations/)
  v.ws.close()
  await h.closed
  const ended = await report()
  assert.deepEqual(ended.pairs, [])
  assert.deepEqual(ended.events, now.events)
})
