import { createServer } from 'node:http'
import { once } from 'node:events'
import { createProvider } from '@molecule/api-realtime-ws'
import { bond } from '@molecule/api-bond'
bond('logger', { debug: () => {}, warn: () => {}, error: () => {} })
const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const provider = createProvider({ httpServer: server })
const events = []
provider.onJoinRequest(({ room, auth }) => {
  if (room === 'error') throw Error('guard')
  return auth.test === 'ok' && room !== 'private'
})
provider.onMessage((room, id, event, data) => events.push([room, event, data]))
const socket = new WebSocket('ws://127.0.0.1:' + server.address().port + '/?test=ok')
const frames = []
socket.addEventListener('message', (e) => {
  const frame = JSON.parse(e.data)
  if (frame.data.presence)
    frame.data.presence = frame.data.presence.map((m) => ({
      clientId: typeof m.clientId === 'string' && m.clientId.length === 36,
    }))
  frames.push(frame)
})
await once(socket, 'open')
const inputs = [
  { event: 'molecule:join', data: {} },
  ...['private', 'error', 'public', 'public'].map((room) => ({
    event: 'molecule:join',
    data: { room },
  })),
  { event: 'molecule:room-send', data: { room: 'private', event: 'x', data: 1 } },
  { event: 'molecule:room-send', data: { room: 'public', event: 'y', data: 2 } },
  { event: 'z', data: { x: true } },
  { room: 'private', data: 'ignored' },
  { event: 'molecule:leave', data: { room: 'public' } },
]
const done = new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(Error('missing leave frame')), 3000)
  socket.addEventListener('message', (e) => {
    if (JSON.parse(e.data).event === 'molecule:left') {
      clearTimeout(timer)
      resolve()
    }
  })
})
for (const payload of inputs) {
  const ack = payload.event === 'molecule:join' ? once(socket, 'message') : null
  socket.send(JSON.stringify(payload))
  if (ack) await ack
}
await done
socket.close()
await once(socket, 'close')
await provider.close()
server.close()
console.log(JSON.stringify({ inputs, frames, events }))
