import { text as readStdin } from 'node:stream/consumers'
import * as api from '@molecule/api-realtime'
import { createProvider } from '@molecule/api-realtime-ws'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { WebSocket } from 'ws'
const rawInput = await readStdin(process.stdin)
if (rawInput.startsWith('{')) {
  const { mode } = JSON.parse(rawInput)
  if (mode === 'extended') {
    const server = createServer()
    const provider = createProvider({ httpServer: server, serverOptions: { maxPayload: 256 } })
    const connections = []
    const disconnections = []
    const receivedMessages = []
    const managed = await provider.createRoom('managed', { persistent: true })
    let firstClientId
    let resolveFirstConn
    const firstConn = new Promise((r) => (resolveFirstConn = r))
    provider.onConnection((clientId, meta) => {
      connections.push({
        hasRemoteAddress: typeof meta?.remoteAddress === 'string' && meta.remoteAddress.length > 0,
      })
      if (!firstClientId) {
        firstClientId = clientId
        resolveFirstConn(clientId)
      }
    })
    const disconnectResolvers = []
    provider.onDisconnection((_clientId, reason) => {
      disconnections.push(reason)
      disconnectResolvers.shift()?.(reason)
    })
    provider.onMessage((roomId, _clientId, name, data) => {
      receivedMessages.push({ roomId, name, data })
      if (name === 'chat') void provider.broadcast(roomId, 'chat', data)
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'ws://127.0.0.1:' + server.address().port
    const nextDisconnect = () =>
      disconnections.length > 0
        ? Promise.resolve(disconnections.shift())
        : new Promise((r) => disconnectResolvers.push(r))
    const openWs = async () => {
      const ws = new WebSocket(url)
      const queue = []
      const waiters = []
      ws.on('message', (raw) => {
        const frame = JSON.parse(raw.toString())
        if (waiters.length) waiters.shift()(frame)
        else queue.push(frame)
      })
      await once(ws, 'open')
      return {
        ws,
        read: () =>
          queue.length
            ? Promise.resolve(queue.shift())
            : new Promise((resolve, reject) => {
                const t = setTimeout(() => reject(new Error('read timed out')), 5000)
                waiters.push((f) => {
                  clearTimeout(t)
                  resolve(f)
                })
              }),
      }
    }
    try {
      const c1 = await openWs()
      const c1Id = await firstConn
      await provider.joinRoom(managed.id, c1Id)
      c1.ws.send(JSON.stringify({ event: 'molecule:join', data: { room: 'proto' } }))
      const joinedFrame = await c1.read()
      const presenceFrame = await c1.read()
      const protoPresence = (await provider.getPresence('proto')).length
      const combinedRooms = (await provider.getRooms()).map((r) => ({
        id: r.id,
        name: r.name,
        count: r.clients.length,
      }))
      c1.ws.send(JSON.stringify({ event: 'molecule:leave', data: { room: 'never-joined' } }))
      const idempotentLeft = await c1.read()
      c1.ws.send(JSON.stringify({ event: 'molecule:future', data: { room: 'proto' } }))
      c1.ws.send(JSON.stringify({ event: 'chat', room: 123, data: 'ignored' }))
      c1.ws.send(JSON.stringify({ data: 'omitted-event' }))
      c1.ws.send(JSON.stringify({ event: 'chat', room: managed.id, data: 'managed-only' }))
      const chatReply = await c1.read()
      for (let i = 0; i < 80; i++) await provider.broadcast(managed.id, 'burst', i)
      const burstValues = []
      for (let i = 0; i < 80; i++) {
        const f = await c1.read()
        burstValues.push(f.data)
      }
      const waitD1 = new Promise((r) => disconnectResolvers.push(r))
      c1.ws.close(1000)
      const d1 = await waitD1

      const c2 = await openWs()
      const waitD2 = new Promise((r) => disconnectResolvers.push(r))
      const waitClientClose = once(c2.ws, 'close')
      c2.ws.send(JSON.stringify({ event: 'big', data: 'x'.repeat(400) }))
      const [clientCloseCode] = await waitClientClose
      const d2 = await waitD2

      console.log(
        JSON.stringify({
          connections,
          joinedEvent: joinedFrame.event,
          presenceRoom: presenceFrame.data.room,
          protoPresence,
          combinedRooms,
          idempotentLeft,
          receivedMessages,
          chatReply,
          burstCount: burstValues.length,
          burstOk: burstValues.every((v, i) => v === i),
          d1,
          d2,
          clientCloseCode,
        }),
      )
    } finally {
      await provider.close()
      server.close()
    }
    process.exit(0)
  }
}
const endpoint = rawInput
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
