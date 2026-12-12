import { createServer } from 'node:http'
import { once } from 'node:events'
for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'])
  delete process.env[key]
const { createProvider } = await import('@molecule/api-analytics-mixpanel')
const requests = []
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const data = JSON.parse(Buffer.from(url.searchParams.get('data'), 'base64'))
  requests.push({ path: url.pathname, data })
  res.end('1')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const provider = createProvider({
    token: 'example',
    groupType: 'team',
    protocol: 'http',
    host: '127.0.0.1:' + server.address().port,
  })
  const user = { userId: 'alice', email: 'a@example.test', name: 'A', traits: { color: 'blue' } }
  const event = {
    anonymousId: 'anon',
    name: 'download',
    timestamp: new Date('2026-01-02T03:04:05.001Z'),
    properties: { total: 1 },
  }
  const page = {
    name: 'product',
    path: '/product',
    userId: 'alice',
    properties: { category: 'test', count: 3 },
  }
  await provider.identify(user)
  await provider.track(event)
  await provider.page(page)
  await provider.group('team-1', { paid: true })
  await provider.flush()
  console.log(JSON.stringify({ user, event, page, requests }))
} finally {
  server.close()
  server.closeAllConnections()
}
