import http from 'node:http'
import { gunzipSync } from 'node:zlib'
import { createProvider as hog } from '@molecule/api-analytics-posthog'
import { createProvider as mix } from '@molecule/api-analytics-mixpanel'
for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'])
  delete process.env[key]
const logs = []
const server = http.createServer(async (req, res) => {
  let buf = []
  for await (const chunk of req) buf.push(chunk)
  const url = new URL(req.url, 'http://localhost')
  const bytes = Buffer.concat(buf)
  let body =
    req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes).toString() : bytes.toString()
  if (url.searchParams.has('data'))
    body = Buffer.from(url.searchParams.get('data'), 'base64').toString()
  logs.push({ path: url.pathname, method: req.method, body })
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(url.pathname === '/batch/' ? '{}' : '1')
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const host = '127.0.0.1:' + server.address().port
const inputs = [
  ['identify', { userId: 'u', email: 'a@example.test', name: 'A', traits: { active: true } }],
  ['identify', { userId: 'u' }],
  [
    'track',
    {
      name: 'hit',
      userId: 'u',
      anonymousId: 'a',
      properties: { p: 1 },
      timestamp: new Date('2026-03-01T00:00:00.789Z'),
    },
  ],
  ['track', { name: 'view', anonymousId: 'a' }],
  ['track', { name: 'anonymous' }],
  [
    'page',
    {
      url: 'https://example.test/a',
      name: 'one',
      path: '/a',
      category: 'home',
      referrer: 'from',
      anonymousId: 'a',
      properties: { page_name: 'custom' },
    },
  ],
  ['page', {}],
  ['group', 'g', { plan: 'basic' }],
  ['group', 'h'],
]
try {
  for (const provider of [
    mix({ token: 'fixture', protocol: 'http', host, groupType: 'team' }),
    hog({ apiKey: 'fixture', host: 'http://' + host, groupType: 'team' }),
  ]) {
    for (const [op, ...args] of inputs) await provider[op](...args)
    await provider.reset?.()
    await provider.flush()
  }
  console.log(JSON.stringify({ logs, inputs }))
} finally {
  server.closeAllConnections()
  server.close()
}
