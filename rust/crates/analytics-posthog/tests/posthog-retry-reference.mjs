import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const { createProvider } = await import(pathToFileURL(process.argv[2]))
const events = []
let firstReceived
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.method, 'POST')
    assert.equal(request.url, '/batch/')
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const raw = Buffer.concat(chunks)
    const { api_key, batch } = JSON.parse(
      request.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw,
    )
    assert.equal(api_key, 'rust-fixture-key')
    assert.equal(batch.length, 1)
    const [event] = batch
    firstReceived ??= Date.now()
    let status = events.length === 0 ? 503 : 200
    if (event.event === 'rust-rejected') status = 400
    events.push(event)
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}')
  } catch {
    response.writeHead(400).end()
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')

try {
  const provider = createProvider({
    host: `http://127.0.0.1:${server.address().port}`,
    apiKey: 'rust-fixture-key',
  })
  const started = Date.now()
  await provider.track({ name: 'rust-retry' })
  await provider.flush()
  assert.equal(events.length, 2)
  assert.deepEqual(events[0], events[1])
  assert.equal(events[0].event, 'rust-retry')
  assert.match(
    events[0].uuid,
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
  )
  const timestamp = Date.parse(events[0].timestamp)
  assert.ok(started <= timestamp && timestamp <= firstReceived)
  await provider.track({ name: 'rust-rejected' })
  await assert.rejects(provider.flush())
  assert.equal(events.length, 3)
  console.log('Published PostHog retained the UUID and enqueue time across its transient retry.')
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
