import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const [module, rustUrl] = process.argv.slice(2)
const { createProvider } = await import(pathToFileURL(module))
const path = '/rust-sse'
const origin = 'https://app.example.test'
const room = 'rust-sse-allowed'
const token = 'rust-sse-fixture'

const publishedServer = createServer((request, response) => {
  if (request.url === '/rust-health') response.end('ok')
})
const published = createProvider({
  httpServer: publishedServer,
  path,
  corsOrigin: origin,
  headers: { 'x-rust-stream': 'fixture' },
  keepAliveInterval: 25,
})
published.onJoinRequest(({ auth, room: name }) => auth.token === token && name === room)
const messages = []
published.onMessage((name, _, event, data) => messages.push([name, event, data]))
const remoteAddresses = []
published.onConnection((_, metadata) => remoteAddresses.push(metadata.remoteAddress))

publishedServer.listen(0, '127.0.0.1')
await once(publishedServer, 'listening')
const publishedBase = `http://127.0.0.1:${publishedServer.address().port}`

function streamReader(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffered = ''
  return async function next() {
    while (!buffered.includes('\n\n')) {
      const { value, done } = await reader.read()
      assert.equal(done, false, 'SSE stream closed before the next frame')
      buffered += decoder.decode(value, { stream: true })
    }
    const boundary = buffered.indexOf('\n\n')
    const lines = buffered.slice(0, boundary).split('\n')
    buffered = buffered.slice(boundary + 2)
    if (lines[0].startsWith(':')) return ['heartbeat', lines[0].slice(1).trim()]
    return [lines[0].slice('event:'.length).trim(), JSON.parse(lines[1].slice('data:'.length))]
  }
}

const keyHeaders = (headers) =>
  Object.fromEntries(
    [
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'access-control-allow-methods',
      'access-control-allow-headers',
      'content-type',
      'cache-control',
      'x-accel-buffering',
      'x-rust-stream',
    ].map((key) => [key, headers.get(key)]),
  )

async function lifecycle(baseUrl) {
  const raw = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) })
  const calls = []
  for (const method of ['OPTIONS', 'PUT', 'HEAD']) {
    const response = await raw(baseUrl, { method, headers: { origin } })
    calls.push([response.status, keyHeaders(response.headers), await response.text()])
  }
  assert.deepEqual(
    calls.map(([status]) => status),
    [204, 405, 405],
  )
  const streamUrl = new URL(baseUrl)
  streamUrl.searchParams.set('token', token)
  streamUrl.searchParams.set('room', `${room},${room}`)
  streamUrl.searchParams.set('rooms', 'rust-sse-denied')
  const controller = new AbortController()
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
  const response = await fetch(streamUrl, { signal })
  assert.equal(response.status, 200)
  const events = []
  try {
    const next = streamReader(response.body)
    const nextEvent = async () => {
      let result = await next()
      while (result[0] === 'heartbeat') result = await next()
      return result
    }
    const [name, { clientId }] = await nextEvent()
    assert.equal(name, 'connected')
    assert.match(clientId, /^[0-9a-f-]{36}$/)
    for (let index = 0; index < 3; index++) {
      const event = await nextEvent()
      events.push(JSON.parse(JSON.stringify(event).replaceAll(clientId, '<client>')))
    }
    assert.deepEqual(
      events.map(([name]) => name),
      ['molecule:joined', 'molecule:presence', 'molecule:join-denied'],
    )
    assert.deepEqual(await next(), ['heartbeat', 'keepalive'])

    const authenticated = new URL(baseUrl)
    authenticated.searchParams.set('token', token)
    const send = async (target, body, bearer) => {
      const result = await raw(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(bearer ? { authorization: `Bearer ${token}` } : {}),
        },
        body,
      })
      calls.push([result.status, keyHeaders(result.headers), await result.json()])
    }
    const payload = (event, data) => JSON.stringify({ clientId, event, data })
    await send(authenticated, '{')
    await send(authenticated, '{}')
    await send(baseUrl, payload('rust-event', {}))
    await send(authenticated, payload(null, {}))
    await send(
      authenticated,
      payload('molecule:room-send', { room, event: 'rust-note', data: { value: 7 } }),
    )
    await send(baseUrl, JSON.stringify({ clientId, data: 'rust-default-message', room: '' }), true)
    await send(authenticated, payload('molecule:join', { room }))
    events.push(await nextEvent())
    await send(authenticated, payload('molecule:leave', { room }))
    events.push(await nextEvent())
    await send(authenticated, payload('molecule:room-send', { room, event: 'rust-note' }))
    await send(authenticated, 'x'.repeat(1_048_577))
    assert.deepEqual(
      calls.slice(3).map(([status]) => status),
      [400, 400, 404, 400, 200, 200, 202, 202, 403, 413],
    )
  } finally {
    controller.abort()
  }
  return { calls, events, headers: keyHeaders(response.headers) }
}

try {
  assert.equal(await (await fetch(`${publishedBase}/rust-health`)).text(), 'ok')
  const expected = await lifecycle(`${publishedBase}${path}`)
  const actual = await lifecycle(rustUrl)
  assert.deepEqual(actual, expected)
  assert.deepEqual(messages, [
    [room, 'rust-note', { value: 7 }],
    [room, 'message', 'rust-default-message'],
  ])
  assert.deepEqual(remoteAddresses, ['127.0.0.1'])
  process.stdout.write(JSON.stringify({ messages, remoteAddresses }))
} finally {
  await published.close()
  publishedServer.closeAllConnections()
  publishedServer.close()
}
