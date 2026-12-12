import * as api from '@molecule/api-realtime'
import { createProvider } from '@molecule/api-realtime-ws'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { WebSocket } from 'ws'
const endpoint = readFileSync(0, 'utf8')
const life = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  life.push(e.message)
}
const callbacks = []
for (const n of [1, 2]) {
  api.onMessage(() => n)
  api.onJoinRequest(() => true)
  api.onDisconnection(() => n)
  api.onConnection(() => n)
}
api.setProvider(
  Object.fromEntries(
    ['onConnection', 'onDisconnection', 'onMessage', 'onJoinRequest'].map((k) => [
      k,
      (h) => callbacks.push(k),
    ]),
  ),
)
api.onJoinRequest(() => false)
api.onMessage(() => {})
api.onConnection(() => {})
api.onDisconnection(() => {})
const server = createServer()
const provider = createProvider({ httpServer: server })
api.setProvider(provider)
life.push(api.hasProvider(), api.getProvider() === provider)
const operations = []
async function run(op, ...args) {
  const row = { op, args }
  try {
    let result = await api[op](...args)
    if (op === 'getPresence')
      result = result.map((p) => {
        if (!(p.joinedAt instanceof Date)) throw Error('missing date')
        return p.clientId
      })
    row.result = structuredClone(result ?? null)
  } catch (e) {
    row.error = e.message
  }
  operations.push(row)
}
for (const [id, persistent] of [
  ['room_1', false],
  ['room_2', true],
]) {
  await run('createRoom', 'sample', { maxClients: 2, persistent, metadata: { tag: 'demo' } })
  for (const client of ['one', 'one', 'two', 'three', 'two']) await run('joinRoom', id, client)
  await run('getRooms')
  await run('getPresence', id)
  await run('broadcast', id, 'update', { n: 1 })
  for (const client of ['other', 'one', 'two', 'two']) await run('leaveRoom', id, client)
  await run('getPresence', id)
  await run('getRooms')
}
for (const op of ['leaveRoom', 'joinRoom', 'getPresence', 'sendTo', 'broadcast'])
  await run(op, 'missing', 'test', {})
api.onJoinRequest(({ room, auth, headers }) => {
  if (room === 'error') throw Error('boom')
  return room !== 'private' && auth.ticket === 'ok' && headers['x-test'] === 'allow'
})
api.onMessage((room, id, name, data) => {
  if (name === 'direct') void api.sendTo(id, name, data)
  else void api.broadcast(room, name, data)
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
async function exercise(url) {
  const frames = [],
    ids = new Map()
  async function connect() {
    const ws = new WebSocket(url + '?ticket=ok', { headers: { 'X-Test': 'allow' } })
    const queue = [],
      waiters = []
    ws.on('message', (raw) => {
      const frame = JSON.parse(raw.toString())
      if (waiters.length) waiters.shift()(frame)
      else queue.push(frame)
    })
    await once(ws, 'open')
    return {
      ws,
      send: (event, room, extra = {}) =>
        ws.send(JSON.stringify({ event, data: { room, ...extra } })),
      async read() {
        const frame = queue.length
          ? queue.shift()
          : await new Promise((resolve, reject) => {
              const timeout = setTimeout(() => reject(Error('timed out at ' + frames.length)), 5000)
              waiters.push((f) => {
                clearTimeout(timeout)
                resolve(f)
              })
            })
        if (frame.event === 'molecule:presence')
          for (const p of frame.data.presence) {
            if (!/^[a-f0-9-]{36}$/.test(p.clientId)) throw Error('invalid client id')
            if (!ids.has(p.clientId)) ids.set(p.clientId, ids.size + 1)
            p.clientId = ids.get(p.clientId)
          }
        frames.push(frame)
      },
    }
  }
  const a = await connect(),
    b = await connect()
  try {
    a.ws.send('x')
    a.ws.send('[]')
    for (const room of ['', 'private', 'error', 'public']) {
      a.send('molecule:join', room)
      await a.read()
    }
    await a.read()
    a.send('molecule:join', 'public')
    await a.read()
    b.send('molecule:room-send', 'public', { event: 'intruder', data: 0 })
    b.send('molecule:join', 'public')
    await b.read()
    await b.read()
    await a.read()
    a.send('molecule:room-send', 'public', { event: 'changed', data: { seq: 1 } })
    await a.read()
    await b.read()
    a.ws.send(JSON.stringify({ event: 'direct', room: 'public', data: 2 }))
    await a.read()
    b.send('molecule:leave', 'public')
    await b.read()
    await a.read()
    b.send('molecule:room-send', 'public', { event: 'intruder', data: 3 })
    b.send('molecule:join', 'public')
    await b.read()
    await b.read()
    await a.read()
    b.ws.close()
    await a.read()
    a.send('molecule:leave', 'public')
    await a.read()
    return frames
  } finally {
    a.ws.terminate()
    b.ws.terminate()
  }
}
try {
  const expected = await exercise('ws://127.0.0.1:' + server.address().port)
  const actual = await exercise(endpoint)
  console.log(JSON.stringify({ expected, actual, operations, life, callbacks }))
} finally {
  await api.close()
  server.close()
}
