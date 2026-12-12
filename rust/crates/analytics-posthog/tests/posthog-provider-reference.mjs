import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'
import { gunzipSync } from 'node:zlib'

const { createProvider } = await import(pathToFileURL(process.argv[2]))
const requests = []
const server = createServer(async (request, response) => {
  assert.equal(request.method, 'POST')
  assert.equal(request.url, '/batch/')
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const bytes = Buffer.concat(chunks)
  requests.push(
    JSON.parse(request.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes),
  )
  response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const provider = createProvider({
    host: `http://127.0.0.1:${server.address().port}`,
    apiKey: 'rust-fixture-key',
    groupType: 'rust-team',
    flushInterval: 0,
  })
  await provider.identify({
    userId: 'rust-test',
    name: 'Rust Fixture',
    traits: { name: 'Rust Override', plan: 'rust-sample' },
  })
  await provider.track({
    name: 'rust-track',
    anonymousId: 'rust-anon',
    timestamp: new Date('2026-03-20T14:45:00+01:00'),
    properties: {
      distinct_id: 'rust-conflict',
      $geoip_disable: false,
      $is_server: false,
      $lib: 'ignored',
      $lib_version: 'ignored',
    },
  })
  await provider.page({ path: '/rust-public', properties: { page_name: 'rust-override' } })
  await provider.group('rust-group', { plan: 'rust-sample' })
  await provider.reset()
  assert.equal(requests.length, 0)
  await provider.flush()
  assert.equal(requests.length, 1)
  const [payload] = requests
  assert.equal(payload.api_key, 'rust-fixture-key')
  assert.equal(payload.batch.length, 4)
  const ids = new Set()
  for (const event of payload.batch) {
    assert.match(event.uuid, /^[0-9a-f-]{14}7[0-9a-f-]{21}$/u)
    ids.add(event.uuid)
    assert.ok(Number.isFinite(Date.parse(event.timestamp)))
    delete event.uuid
    if (event.event !== 'rust-track') delete event.timestamp
    assert.equal(event.properties.$lib, 'posthog-node')
    assert.equal(event.properties.$lib_version, '5.57.1')
    assert.equal(event.properties.$is_server, true)
    assert.equal(event.properties.$geoip_disable, true)
    delete event.properties.$lib
    delete event.properties.$lib_version
  }
  assert.equal(ids.size, 4)
  process.stdout.write(JSON.stringify({ api_key: payload.api_key, batch: payload.batch }))
} finally {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
