const { readFileSync } = require('node:fs')

// Media bypasses the broker. Never infer usage from client reports or the
// number of live sessions. The egress meter also covers old TURN allocations.
function dailyUsage (config, now = Date.now()) {
  if (!config.dailyGB) return null
  const limit = config.dailyGB * 1e9
  try {
    const { day, used, bytes, timestamp } = JSON.parse(readFileSync(config.usageFile, 'utf8'))
    // The first poll after midnight may still see yesterday's last sample.
    // Keep its decision until the kernel resets, without dropping healthy pairs.
    if (Number.isSafeInteger(timestamp) && Math.abs(now - timestamp) <= 10000 &&
        day === new Date(timestamp).toISOString().slice(0, 10) &&
        Number.isSafeInteger(used) && used >= 0 && bytes === limit) {
      return { used, bytes, day }
    }
  } catch {
    // A missing or broken meter must not grant unlimited relay credentials.
  }
  return null
}

function dailyLimit (config, now) {
  if (!config.dailyGB) return null
  const usage = dailyUsage(config, now)
  if (!usage) return [4503, 'meter']
  return usage.used >= usage.bytes ? [4420, 'daily:' + config.dailyGB] : null
}

module.exports = { dailyLimit, dailyUsage }
