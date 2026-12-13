import http from 'node:http'
import { createProvider } from '@molecule/api-uptime-fetch'
const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'text/plain')
  res.setHeader('X-Private', 'ignored')
  res.setHeader('Server', 'contract')
  if (req.url === '/redirect') return res.writeHead(303, { location: '/ok' }).end()
  if (req.url === '/loop') return res.writeHead(302, { location: '/loop' }).end()
  if (req.url === '/other') return res.writeHead(301, { location: 'file:///x' }).end()
  if (req.url === '/large') return res.end('A'.repeat(1000000) + 'end')
  if (req.url === '/slow') return
  if (req.url === '/missing') return res.writeHead(404).end('missing')
  res.end('hello')
})
server.listen(0, '127.0.0.1')
await new Promise((r) => server.once('listening', r))
const url = 'http://127.0.0.1:' + server.address().port
const local = createProvider({ allowPrivateTargets: true })
const cases = []
for (const [path, opts = {}] of [
  ['/ok'],
  ['/ok', { method: 'HEAD' }],
  ['/redirect', { method: 'HEAD' }],
  ['/loop'],
  ['/other'],
  ['/ok', { expectText: 'hello' }],
  ['/large', { expectText: 'end' }],
  ['/missing', { expectStatus: 404 }],
  ['/missing', { expectText: 'hello' }],
  ['/slow', { timeoutMs: 1000 }],
]) {
  const spec = { url: url + path, ...opts }
  cases.push([spec, await local.probe(spec)])
}
const refused = await createProvider().probe({ url })
console.log(JSON.stringify({ cases, refused, url }))
process.stdin.resume()
process.stdin.on('end', () => process.exit(0))
