const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { createHash, X509Certificate } = require('node:crypto')
const { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const tls = require('node:tls')
const https = require('node:https')
const { WebSocket } = require('ws')
const { configuration, createBroker } = require('../server')
const { directTls } = require('../direct-tls')

function directory (t) {
  const dir = mkdtempSync(join(tmpdir(), 'broker-tls-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function listen (server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return '127.0.0.1:' + server.address().port
}

function fingerprint (cert) {
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return 'SHA256:' + createHash('sha256').update(spki).digest('base64url')
}

async function inspect (server) {
  // Test-only handshake to read the presented public key. Send no application data.
  const socket = tls.connect({ host: '127.0.0.1', port: server.address().port, rejectUnauthorized: false })
  try {
    await once(socket, 'secureConnect')
    const cert = socket.getPeerX509Certificate()
    assert.equal(cert.ca, false)
    assert.ok(cert.verify(cert.publicKey))
    assert.equal(fingerprint(cert), server.fingerprint)
    return cert
  } finally {
    socket.destroy()
  }
}

test('direct WSS is opt-in and ignores forwarded addresses', () => {
  assert.equal(configuration({}).tls, null)
  for (const port of ['0', '65536', 'bad']) assert.throws(() => configuration({ TLS_PORT: port }))
  const config = configuration({ TLS_PORT: '8443', TRUSTED_PROXIES: '127.0.0.1' })
  assert.deepEqual(config.tls, { port: 8443, bind: '127.0.0.1', directory: 'state/tls' })
  assert.deepEqual(config.ip.proxies, [])
})

test('direct WSS pairs pinned clients, rejects wrong pins and keeps HTTP endpoints private', async t => {
  const broker = createBroker(configuration({
    TLS_PORT: '8443', TLS_DIR: directory(t), STUN_URL: '', ADMIN_TOKEN: 'x'.repeat(32)
  }))
  t.after(() => broker.shutdown())
  const local = await listen(broker)
  const server = broker.tlsServer
  const address = await listen(server)
  const cert = await inspect(server)
  const options = pin => ({
    ca: cert.toString(),
    agent: false,
    checkServerIdentity: (_, peer) => {
      if (fingerprint(new X509Certificate(peer.raw)) !== pin) return new Error('Unexpected public key')
    }
  })
  const url = 'wss://' + address + '/v1'
  const mismatch = new WebSocket(url, options('wrong'))
  await assert.rejects(once(mismatch, 'open'), /Unexpected public key/)
  const trusted = options(server.fingerprint)
  for (const path of ['/admin', '/admin/data', '/healthz', '/api/status']) {
    const [res] = await once(https.get('https://' + address + path, trusted), 'response')
    assert.equal(res.statusCode, 404)
    res.resume()
  }
  const plain = new WebSocket('ws://' + local + '/v1', { handshakeTimeout: 1500 })
  await assert.rejects(once(plain, 'open'))
  const host = new WebSocket(url, trusted)
  await once(host, 'open')
  host.send(JSON.stringify({ type: 'host' }))
  const waiting = JSON.parse((await once(host, 'message'))[0])
  assert.equal(waiting.type, 'waiting')
  const viewer = new WebSocket(url, trusted)
  await once(viewer, 'open')
  const paired = Promise.all([host, viewer].map(ws => once(ws, 'message')))
  viewer.send(JSON.stringify({ type: 'join', room: waiting.room }))
  for (const [data] of await paired) assert.equal(JSON.parse(data).type, 'paired')
  assert.equal((await (await fetch('http://' + local + '/healthz')).json()).active, 1)
  const forwarded = once(viewer, 'message')
  host.send(Buffer.from('test'))
  assert.deepEqual(await forwarded, [Buffer.from('test'), true])
  host.close()
  viewer.close()
})

test('renewal and restart preserve the key, a new installation has a new key', async t => {
  const dir = directory(t)
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() })
  const first = directTls(dir)
  t.after(() => first.close())
  await listen(first)
  const before = await inspect(first)
  t.mock.timers.tick(301 * 86400000)
  const after = await inspect(first)
  assert.notEqual(after.serialNumber, before.serialNumber)
  const next = directTls(dir)
  t.after(() => next.close())
  await listen(next)
  assert.equal(fingerprint(await inspect(next)), fingerprint(before))
  const other = directTls(directory(t))
  t.after(() => other.close())
  assert.notEqual(other.fingerprint, first.fingerprint)
})

test('an unsafe or unreadable key never silently changes the server identity', t => {
  const dir = directory(t)
  const file = join(dir, 'server-key.pem')
  directTls(dir).close()
  if (process.platform !== 'win32') {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    chmodSync(file, 0o644)
    assert.throws(() => directTls(dir), /private TLS key/)
    chmodSync(file, 0o600)
  }
  writeFileSync(file, 'invalid')
  assert.throws(() => directTls(dir))
  assert.equal(readFileSync(file, 'utf8'), 'invalid')
})
