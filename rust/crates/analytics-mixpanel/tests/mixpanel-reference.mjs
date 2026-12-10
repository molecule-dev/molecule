import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const entry = process.argv[2]
const { createProvider } = await import(pathToFileURL(entry))
const requests = []
const server = createServer((request, response) => {
  try {
    const url = new URL(request.url, 'http://127.0.0.1')
    assert.equal(request.method, 'GET')
    assert.equal(url.searchParams.get('ip'), '0')
    assert.equal(url.searchParams.get('verbose'), '0')
    const record = JSON.parse(Buffer.from(url.searchParams.get('data'), 'base64').toString())
    if (record.properties) {
      assert.equal(record.properties.mp_lib, 'node')
      assert.match(record.properties.$lib_version, /^\d+\.\d+\.\d+$/)
      delete record.properties.mp_lib
      delete record.properties.$lib_version
    }
    requests.push([url.pathname.replace(/^\//u, '').replace(/\/$/u, ''), record])
    response.end(record.event === 'rust-rejected' ? '0' : '1')
  } catch {
    response.writeHead(500).end('invalid synthetic request')
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
let warning
const warn = console.warn
console.warn = (message) => {
  warning = message
}
try {
  const provider = createProvider({
    token: 'rust-fixture-token',
    host: `127.0.0.1:${server.address().port}`,
    protocol: 'http',
    groupType: 'rust-company',
  })
  await provider.identify({
    userId: 'rust-person',
    email: 'fixture@example.test',
    traits: { plan: 'rust-paid', ip: '192.0.2.10', $ignore_time: true },
  })
  await provider.track({
    name: 'rust-signup',
    anonymousId: 'rust-visitor',
    timestamp: new Date('2026-01-01T00:00:00.999Z'),
    properties: { token: 'rust-other' },
  })
  await provider.page({ userId: 'rust-person', path: '/rust-index' })
  await provider.group('rust-group')
  await provider.group('rust-profile-modifiers', { ip: null, $ignore_time: false })
  await provider.flush()
  await assert.rejects(
    provider.track({ name: 'rust-invalid-time', properties: { time: 'invalid' } }),
  )
  await assert.rejects(provider.track({ name: 'rust-rejected' }))
  const disabled = createProvider({ token: '' })
  await disabled.group('rust-disabled')
  assert.match(warning, /MIXPANEL_TOKEN is not set/u)
  assert.match(warning, /https:\/\/mixpanel\.com\/settings\/project/u)
  assert.equal(requests.length, 6)
  process.stdout.write(JSON.stringify(requests))
} finally {
  console.warn = warn
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
}
