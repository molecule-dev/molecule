/** Compare the same native WebSocket clients against published npm and PHP servers. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'

import * as realtime from '@molecule/api-realtime'
import { createProvider } from '@molecule/api-realtime-ws'

async function managed(steps) {
  const provider = createProvider({ deferAttach: true })
  realtime.setProvider(provider)
  const results = []
  for (const [operation, ...args] of steps) {
    try {
      const result = await realtime[operation](...args)
      if (operation === 'getPresence') {
        for (const client of result) {
          assert.ok(client.joinedAt instanceof Date)
        }
      }
      // Capture membership when the call returns, before later leaves mutate clients.
      const snapshot = structuredClone(result)
      if (operation === 'getPresence') for (const client of snapshot) delete client.joinedAt
      results.push(snapshot)
    } catch (error) {
      results.push({ error: error.message })
    }
  }
  await provider.close()
  return results
}

async function connect(address) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const socket = new WebSocket(`ws://${address}/api/realtime?client=test`)
    const frames = []
    socket.addEventListener('message', ({ data }) => frames.push(JSON.parse(data)))
    try {
      await once(socket, 'open', { signal: AbortSignal.timeout(500) })
    } catch (_error) {
      socket.close()
      await sleep(20)
      continue
    }
    return {
      send: (event, data) => socket.send(JSON.stringify({ event, data })),
      close: () => socket.close(),
      next: async () => {
        for (let i = 0; i < 200; i++) {
          if (frames.length) return frames.shift()
          await sleep(10)
        }
        throw new Error('Realtime frame timeout')
      },
    }
  }
  throw new Error('Could not connect to realtime server.')
}

async function journey(address) {
  const first = await connect(address)
  const second = await connect(address)
  const trace = []
  const ids = new Map()
  async function take(client) {
    const frame = await client.next()
    for (const entry of frame.data.presence ?? []) {
      assert.match(entry.clientId, /^[a-f0-9-]{36}$/)
      if (!ids.has(entry.clientId)) ids.set(entry.clientId, ids.size + 1)
      entry.clientId = ids.get(entry.clientId)
    }
    trace.push(frame)
  }
  try {
    const join = 'molecule:join'
    const leave = 'molecule:leave'
    const room = { room: 'public' }
    first.send(join, { room: 'private' })
    await take(first)
    first.send(join, { room: 'broken' })
    await take(first)
    first.send(join, { room: '' })
    await take(first)
    first.send(join, room)
    await take(first)
    await take(first)
    first.send(join, room)
    await take(first)
    second.send(join, room)
    await take(second)
    await take(second)
    await take(first)
    first.send('molecule:room-send', { ...room, event: 'update', data: { nested: [1, 2] } })
    await take(first)
    await take(second)
    second.send('echo', 'reply')
    await take(second)
    first.send(leave, room)
    await take(first)
    await take(second)
    first.send(leave, room)
    await take(first)
    first.send(join, room)
    await take(first)
    await take(first)
    await take(second)
    second.close()
    await take(first)
    assert.equal(ids.size, 2)
    return trace
  } finally {
    first.close()
    second.close()
  }
}

if (process.argv[2] === 'managed') {
  process.stdout.write(JSON.stringify(await managed(JSON.parse(process.argv[3]))))
} else {
  const server = createServer()
  const provider = createProvider({ httpServer: server })
  realtime.onJoinRequest(({ auth, room }) => auth.client === 'test' && room !== 'private')
  realtime.onMessage((room, sender, event, payload) =>
    event === 'echo'
      ? realtime.sendTo(sender, event, payload)
      : realtime.broadcast(room, event, payload),
  )
  realtime.setProvider(provider)
  realtime.onJoinRequest(({ room }) => {
    if (room === 'broken') throw new Error('test guard failure')
    return true
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const expected = await journey(`127.0.0.1:${server.address().port}`)
    const actual = await journey(process.argv[2])
    process.stdout.write(JSON.stringify({ expected, actual }))
  } finally {
    await provider.close()
    server.close()
  }
}
