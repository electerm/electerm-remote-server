const { createServer } = require('node:net')
const { existsSync, lstatSync, unlinkSync } = require('node:fs')

// Use a dedicated socket inside a directory accessible only by the service UID.
module.exports = function relayNotices (broker, path) {
  if (existsSync(path) && lstatSync(path).isSocket()) unlinkSync(path)
  const listener = createServer(socket => {
    let input = ''
    socket.setTimeout(1000, () => socket.destroy())
    socket.on('error', () => socket.destroy())
    socket.on('data', data => {
      input += data
      if (input.length > 80) socket.destroy()
    })
    socket.on('end', () => {
      const match = /^(bandwidth|allocations|relayCapacity) (\d+:[a-f0-9]{24})$/.exec(input)
      if (match) broker.reportTurnLimit(match[2], match[1])
    })
  })
  listener.listen(path)
  broker.once('close', () => listener.close())
  return listener
}
