const { execFileSync } = require('node:child_process')
const { createHash, generateKeyPairSync, X509Certificate } = require('node:crypto')
const { lstatSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:https')
const { dirname, resolve } = require('node:path')

const day = 86400000

// Only the key is durable. A new certificate for the same key has the same pin.
function identity (file) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info) {
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('Expected a private TLS key file (mode 0600) at ' + file)
    }
    return readFileSync(file)
  }
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const key = privateKey.export({ format: 'pem', type: 'pkcs8' })
  writeFileSync(file, key, { flag: 'wx', mode: 0o600 })
  return key
}

function certificate (file) {
  return execFileSync('openssl', [
    'req', '-new', '-x509', '-sha256', '-days', '365', '-key', file, '-passin', 'pass:',
    '-subj', '/CN=Electerm Remote Server', '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=critical,digitalSignature', '-addext', 'extendedKeyUsage=serverAuth'
  ], { timeout: 10000, stdio: 'pipe' })
}

function directTls (directory) {
  const file = resolve(directory, 'server-key.pem')
  const key = identity(file)
  const cert = certificate(file)
  const spki = new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })
  const options = { key, minVersion: 'TLSv1.2', handshakeTimeout: 10000 }
  // WebSocketServer handles upgrades. Never route management requests here.
  const server = createServer({ ...options, cert }, (req, res) => res.writeHead(404).end())
  server.fingerprint = 'SHA256:' + createHash('sha256').update(spki).digest('base64url')

  // Replace the certificate in memory without interrupting active connections.
  // Keep the original key even if the file changes while the process is running.
  let renewAt = Date.now() + 300 * day
  const timer = setInterval(() => {
    if (Date.now() < renewAt) return
    try {
      server.setSecureContext({ ...options, cert: certificate(file) })
      renewAt = Date.now() + 300 * day
    } catch {
      console.error('TLS certificate renewal failed. Check OpenSSL and the original server key. Retrying tomorrow.')
    }
  }, day).unref()
  server.once('close', () => clearInterval(timer))
  return server
}

module.exports = { directTls }
