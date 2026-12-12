import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import assert from 'node:assert/strict'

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

  if (parsed.pathname === '/pending') return

  if (parsed.pathname === '/redirect') {
    res.writeHead(302, { Location: '/echo' }).end()
    return
  }

  if (parsed.pathname === '/set-cookie') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'mol_chrome=present; Path=/; SameSite=Lax',
    })
    res.end(JSON.stringify({ set: true }))
    return
  }

  if (parsed.pathname === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
    const bytes = Buffer.from('héllo 🌍', 'utf8')
    res.write(bytes.subarray(0, 2))
    await new Promise((resolve) => setTimeout(resolve, 25))
    res.write(bytes.subarray(2, 8))
    await new Promise((resolve) => setTimeout(resolve, 25))
    res.end(bytes.subarray(8))
    return
  }

  if (parsed.pathname === '/unauth') {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        code: 'TOKEN_EXPIRED',
        error: 'Session expired',
        token: 'leaked-token',
      }),
    )
    return
  }

  const chunks = []
  for await (const part of req) chunks.push(part)
  res.writeHead(200, { 'Content-Type': 'application/json', 'X-Result': 'ok' })
  res.end(
    JSON.stringify({
      method: req.method,
      url: req.url,
      cookie: req.headers.cookie ?? null,
      authorization: req.headers.authorization ?? null,
      contentType: req.headers['content-type'] ?? null,
      body: Buffer.concat(chunks).toString('utf8'),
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
    '--dart-define=HTTP_ORIGIN=http://localhost:' + server.address().port,
  ]
  if (process.argv[2]) {
    args.push('--file-reporter=json:' + process.argv[2])
  }
  args.push('test/http_chrome.dart')
  const child = spawn('flutter', args, { stdio: 'inherit' })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
