import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { createProvider } from '@molecule/api-realtime-sse'

const server = createServer()
const origin = 'https://example.test'
const provider = createProvider({
  httpServer: server,
  corsOrigin: origin,
  headers: { 'X-Test': 'stream' },
})
provider.onJoinRequest((req) => req.auth.client === 'test' && req.room !== 'private')
provider.onJoinRequest((req) => {
  if (req.room === 'broken') throw Error('denied')
  return true
})
provider.onMessage((room, id, event, data) =>
  event === 'echo' ? provider.sendTo(id, event, data) : provider.broadcast(room, event, data),
)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
async function exercise(address) {
  const results = []
  const url = 'http://' + address + '/sse'
  const headers = { cookie: 'client=one', authorization: 'Bearer demo' }
  const known = new Map()
  const normalize = (data) => JSON.parse(JSON.stringify(data, (_, v) => known.get(v) ?? v))
  const connect = async (name, rooms) => {
    const abort = new AbortController()
    const response = await fetch(url + '?client=test&token=demo&' + rooms, {
      headers,
      signal: abort.signal,
    })
    assert.equal(response.status, 200)
    for (const key of [
      'content-type',
      'cache-control',
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'x-accel-buffering',
      'x-test',
    ])
      results.push(response.headers.get(key))
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
    let raw = ''
    const next = async () => {
      while (!raw.includes('\n\n')) {
        const { value, done } = await reader.read()
        assert.ok(!done)
        raw += value
      }
      const i = raw.indexOf('\n\n')
      const frame = raw.slice(0, i)
      raw = raw.slice(i + 2)
      const [event, payload] = frame.split('\n')
      assert.ok(event.startsWith('event: ') && payload.startsWith('data: '))
      const data = JSON.parse(payload.slice(6))
      if (event === 'event: connected') {
        assert.match(data.clientId, /^[a-f0-9-]{36}$/)
        known.set(data.clientId, name)
      }
      results.push([event.slice(7), normalize(data)])
      return data
    }
    const { clientId } = await next()
    return { clientId, next, close: () => abort.abort() }
  }
  for (const method of ['OPTIONS', 'PUT']) {
    const r = await fetch(url, { method })
    results.push([
      r.status,
      ...[
        'access-control-allow-origin',
        'access-control-allow-credentials',
        'access-control-allow-methods',
        'access-control-allow-headers',
      ].map((k) => r.headers.get(k)),
    ])
  }
  const a = await connect('a', 'rooms=shared,private&room=shared&room=broken')
  for (let i = 0; i < 4; i++) await a.next()
  const b = await connect('b', 'room=shared')
  await b.next()
  await b.next()
  await a.next()
  const post = async (body, h = headers) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: h,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    })
    results.push([
      r.status,
      r.headers.get('content-type')?.split(';')[0],
      r.headers.get('access-control-allow-origin'),
      await r.json(),
    ])
  }
  const send = (event, data) => post({ clientId: a.clientId, event, data })
  await post('not json')
  await post({})
  await post('x'.repeat(1048577))
  await post({ clientId: 'missing' })
  await post({ clientId: a.clientId }, { ...headers, cookie: 'wrong' })
  await post({ clientId: a.clientId }, { ...headers, authorization: 'Bearer other' })
  for (const event of [
    '',
    'bad\nname',
    'molecule:join',
    'molecule:leave',
    'molecule:room-send',
    'molecule:other',
  ])
    await send(event, {})
  await send('molecule:room-send', { room: 'other', event: 'echo' })
  await send('molecule:room-send', { room: 'shared', event: 'news', data: { msg: 'olá' } })
  await a.next()
  await b.next()
  await send('echo', ['yes'])
  await a.next()
  await send('molecule:leave', { room: 'shared' })
  await a.next()
  await b.next()
  await send('molecule:join', { room: 'shared' })
  await a.next()
  await a.next()
  await b.next()
  b.close()
  await a.next()
  a.close()
  return results
}
try {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch('http://' + process.argv[2] + '/sse', { method: 'OPTIONS' })
      break
    } catch {
      await sleep(30)
    }
  }
  const expected = await exercise('127.0.0.1:' + server.address().port)
  const actual = await exercise(process.argv[2])
  console.log(JSON.stringify({ expected, actual }))
} finally {
  await provider.close()
  server.closeAllConnections()
  server.close()
}
