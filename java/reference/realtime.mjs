import * as api from '@molecule/api-realtime'
import { createProvider } from '@molecule/api-realtime-ws'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { deepStrictEqual, strictEqual } from 'node:assert'
const server = createServer()
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const provider = createProvider({ httpServer: server })
const rows = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  rows.push([e.message, e.cause.message])
}
const registrations = []
for (const method of ['onMessage', 'onConnection', 'onDisconnection', 'onJoinRequest']) {
  const fn = provider[method].bind(provider)
  provider[method] = (handler) => {
    registrations.push(method)
    fn(handler)
  }
}
api.onJoinRequest((req) => req.room !== 'private' && req.auth.key === 'ok')
api.onMessage((room, id, event, data) => api.sendTo(id, 'echo', { room, event, data }))
api.onDisconnection(() => {})
api.onConnection(() => {})
api.setProvider(provider)
api.registerJoinGuard(() => true)
api.registerMessage(() => {})
api.registerConnection(() => {})
api.registerDisconnection(() => {})
rows.push(api.hasProvider(), api.getProvider() === provider, registrations)
const snapshot = async () => rows.push(JSON.parse(JSON.stringify(await api.getRooms())))
const failure = async (fn) => {
  try {
    await fn()
  } catch (e) {
    rows.push(e.message)
    return
  }
  throw new Error('expected rejection')
}
const { id } = await api.createRoom('chat', { maxClients: 2, metadata: { version: 1 } })
await api.createRoom('stored', { persistent: true, metadata: {} })
await api.joinRoom(id, 'a')
await api.joinRoom(id, 'a')
await api.joinRoom(id, 'b')
await snapshot()
rows.push((await api.getPresence(id)).map((p) => p.clientId))
await failure(() => api.joinRoom(id, 'b'))
await api.broadcast(id, 'event', 1)
await api.leaveRoom(id, 'b')
await api.leaveRoom(id, 'a')
await snapshot()
await failure(() => api.getPresence(id))
await failure(() => api.sendTo('a', 'event', 1))
await failure(() => api.broadcast(id, 'event', 1))
async function exercise(port) {
  const sockets = []
  const frames = []
  async function open(key) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/realtime?key=${key}`)
    sockets.push(ws)
    const q = []
    let unblock
    ws.onmessage = ({ data }) => {
      q.push(JSON.parse(data))
      unblock?.()
    }
    await once(ws, 'open')
    return {
      send: (event, data) => ws.send(JSON.stringify({ event, data })),
      async receive(event) {
        if (!q.length)
          await new Promise((resolve) => {
            unblock = resolve
          })
        const frame = q.shift()
        strictEqual(frame.event, event)
        frames.push(frame)
      },
    }
  }
  const ids = new Map()
  try {
    const a = await open('ok'),
      b = await open('ok'),
      c = await open('bad')
    const data = { room: 'shared:1' }
    a.send('molecule:join', {})
    await a.receive('molecule:join-denied')
    a.send('molecule:join', { room: 'private' })
    await a.receive('molecule:join-denied')
    c.send('molecule:join', data)
    await c.receive('molecule:join-denied')
    a.send('molecule:join', data)
    await a.receive('molecule:joined')
    await a.receive('molecule:presence')
    a.send('molecule:join', data)
    await a.receive('molecule:joined')
    b.send('molecule:join', data)
    await b.receive('molecule:joined')
    await b.receive('molecule:presence')
    await a.receive('molecule:presence')
    b.send('molecule:room-send', { room: 'other', event: 'invalid' })
    b.send('molecule:room-send', { ...data, event: 'one', data: { hello: 'world' } })
    await b.receive('echo')
    b.send('two', 2)
    await b.receive('echo')
    b.send('molecule:leave', data)
    await b.receive('molecule:left')
    await a.receive('molecule:presence')
    a.send('molecule:leave', data)
    await a.receive('molecule:left')
    for (const frame of frames)
      for (const member of frame.data.presence ?? []) {
        strictEqual(typeof member.clientId, 'string')
        if (!ids.has(member.clientId)) ids.set(member.clientId, ids.size)
        member.clientId = ids.get(member.clientId)
      }
    strictEqual(ids.size, 2)
    return frames
  } finally {
    for (const socket of sockets) socket.close()
  }
}
const timeout = setTimeout(() => {
  throw Error('realtime timeout')
}, 15000)
try {
  const expected = await exercise(server.address().port)
  const actual = await exercise(process.argv[2])
  deepStrictEqual(actual, expected)
} finally {
  clearTimeout(timeout)
  await api.close()
  server.close()
}
console.log(JSON.stringify(rows))
