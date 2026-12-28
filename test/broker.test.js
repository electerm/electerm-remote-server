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
  async function connect (room) {
    const ws = new WebSocket('ws://' + address + '/v1')
    const closed = once(ws, 'close').then(([code]) => code)
    const send = type => ws.send(JSON.stringify({ type, room }))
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
  return { host, connect, counts }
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
