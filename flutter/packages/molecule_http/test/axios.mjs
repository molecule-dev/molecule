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
const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Example')
  res.setHeader('Access-Control-Expose-Headers', 'X-Result')
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }
  if (req.url === '/axios.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(client)
    return
  }
  if (req.url === '/pending') return
  if (req.url === '/missing') {
    res.writeHead(404).end('not found')
    return
  }
  if (req.url === '/redirect') {
    res.writeHead(302, { Location: '/other' }).end()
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
      data: Buffer.concat(chunks).toString('utf8'),
    }),
  )
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const child = spawn(
    'flutter',
    [
      'test',
      '--no-pub',
      '--platform',
      'chrome',
      '--dart-define=AXIOS_ORIGIN=http://127.0.0.1:' + server.address().port,
      '--file-reporter=json:' + process.argv[3],
      'test/axios_chrome.dart',
    ],
    { stdio: 'inherit' },
  )
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
