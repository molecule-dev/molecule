import { createServer } from 'node:http'
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { extname, join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const dir = process.argv[2]
assert.ok(dir, 'Expected path to @sqlite.org/sqlite-wasm package directory as argv[2]')
assert.equal(
  JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version,
  JSON.parse(
    readFileSync('../../../packages/app/bonds/local-database/sqlite-wasm/package.json', 'utf8'),
  ).dependencies['@sqlite.org/sqlite-wasm'],
)

const distDir = resolve(join(dir, 'dist'))
const mimeTypes = {
  '.mjs': 'application/javascript; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
}

const server = createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS')
  if (req.method === 'OPTIONS') {
    res.writeHead(204).end()
    return
  }
  const pathname = new URL(req.url, 'http://localhost').pathname
  const rel = pathname.replace(/^\/+/, '')
  const filePath = resolve(distDir, rel)
  if (!filePath.startsWith(distDir + '/') || !existsSync(filePath)) {
    res.writeHead(404).end('not found')
    return
  }
  const contentType = mimeTypes[extname(filePath)] ?? 'application/octet-stream'
  res.writeHead(200, { 'Content-Type': contentType })
  res.end(readFileSync(filePath))
})

server.listen(0, 'localhost')
await once(server, 'listening')

try {
  const args = [
    'test',
    '--no-pub',
    '--platform',
    'chrome',
    '--dart-define=SQLITE_WASM_ORIGIN=http://localhost:' + server.address().port,
  ]
  if (process.argv[3]) {
    args.push('--file-reporter=json:' + process.argv[3])
  }
  args.push('test/sqlite_wasm_chrome.dart')
  const child = spawn('flutter', args, { stdio: 'inherit' })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
