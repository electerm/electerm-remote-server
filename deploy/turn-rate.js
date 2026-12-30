// Update just the existing coturn allocation rate, offline, before a restart.
const fs = require('node:fs')
const { randomBytes } = require('node:crypto')

function applyRate (file, value) {
  const mbps = Number(value)
  if (!Number.isSafeInteger(mbps) || mbps < 1 || mbps > 1000000) throw Error('Invalid TURN_LIMIT_MBPS')
  const stat = fs.lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid()) throw Error('Expected an owned regular coturn config')
  const content = fs.readFileSync(file, 'utf8')
  const lines = content.split('\n')
  const directives = lines.filter(line => /^\s*max-bps\b/.test(line))
  if (directives.length !== 1 || !/^\s*max-bps\s*=\s*\d+\s*$/.test(directives[0])) {
    throw Error('Expected exactly one max-bps=<bytes/sec> line')
  }
  const updated = content.replace(/^(\s*max-bps\s*=\s*)\d+/m, (_, prefix) => prefix + mbps * 125000)
  if (content === updated) return false
  const temp = file + '.' + randomBytes(8).toString('hex')
  try {
    fs.writeFileSync(temp, updated, { mode: 0o600, flag: 'wx' })
    fs.renameSync(temp, file)
  } finally {
    fs.rmSync(temp, { force: true })
  }
  return true
}

if (require.main === module) {
  const changed = applyRate(process.argv[2], process.env.TURN_LIMIT_MBPS)
  console.log(changed ? 'Updated max-bps. Restart coturn when idle.' : 'max-bps already matches.')
}

module.exports = { applyRate }
