import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const dir = process.argv[2]
assert.equal(
  JSON.parse(readFileSync(join(dir, 'package.json'))).version,
  JSON.parse(readFileSync('../../../packages/app/bonds/http/axios/package.json')).devDependencies
    .axios,
)
const client = readFileSync(join(dir, 'dist/axios.min.js'))
let retryAttempts = 0
const server = createServer(async (req, res) => {
  const origin = req.headers.origin
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Access-Control-Allow-Credentials', 'true')
    res.setHeader('Vary', 'Origin')
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type,Authorization,X-Example,Idempotency-Key',
  )
  res.setHeader('Access-Control-Expose-Headers', 'X-Result,Retry-After')
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }
  const parsed = new URL(req.url, 'http://127.0.0.1')
  if (parsed.pathname === '/axios.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(client)
    return
  }
  if (parsed.pathname === '/pending') return
  if (parsed.pathname === '/missing') {
    res.writeHead(404).end('not found')
    return
  }
  if (parsed.pathname === '/redirect') {
    res.writeHead(302, { Location: '/other' }).end()
    return
  }
  if (parsed.pathname === '/set-cookie') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'mol_axios=yes; Path=/; SameSite=Lax',
    })
    res.end(JSON.stringify({ set: true }))
    return
  }
  if (parsed.pathname === '/retry') {
    retryAttempts += 1
    if (retryAttempts === 1) {
      res.writeHead(503, { 'Retry-After': '0', 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'busy' }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, attempts: retryAttempts }))
    return
  }
  if (parsed.pathname === '/unauth') {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 'INVALID_BEARER',
        error: 'Unauthorized',
        password: 'super-secret-password',
      }),
    )
    return
  }
  const chunks = []
  for await (const part of req) chunks.push(part)
  res.writeHead(200, { 'Content-Type': 'application/json', 'X-Result': 'echo' })
  res.end(
    JSON.stringify({
      method: req.method,
      url: req.url,
      header: req.headers['x-example'],
      authorization: req.headers.authorization ?? null,
      cookie: req.headers.cookie ?? null,
      data: Buffer.concat(chunks).toString('utf8'),
    }),
  )
})
server.listen(0, 'localhost')
await once(server, 'listening')
try {
  const args = [
    'test',
    '--no-pub',
    '--platform',
    'chrome',
    '--dart-define=AXIOS_ORIGIN=http://localhost:' + server.address().port,
  ]
  if (process.argv[3]) {
    args.push('--file-reporter=json:' + process.argv[3])
  }
  args.push('test/axios_chrome.dart')
  const child = spawn('flutter', args, { stdio: 'inherit' })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
