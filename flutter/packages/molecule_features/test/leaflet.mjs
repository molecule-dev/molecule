import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const dir = process.argv[2]
const versions = JSON.parse(
  readFileSync('../../../packages/app/bonds/maps/leaflet/package.json'),
).dependencies
for (const name of ['leaflet']) {
  assert.equal(JSON.parse(readFileSync(join(dir, name, 'package.json'))).version, versions[name])
}
const files = new Map(
  [
    'leaflet.js',
    'leaflet.css',
    'images/marker-icon.png',
    'images/marker-icon-2x.png',
    'images/marker-shadow.png',
  ].map((file) => ['/' + file, readFileSync(join(dir, 'leaflet/dist', file))]),
)
const tile = readFileSync(join(dir, 'leaflet/dist/images/layers.png'))
const server = createServer((req, res) => {
  const path = req.url
  const content = path.startsWith('/tiles/') ? tile : files.get(path)
  if (!content) return res.writeHead(404).end()
  const type = path.endsWith('.css')
    ? 'text/css'
    : path.endsWith('.js')
      ? 'application/javascript'
      : 'image/png'
  res.writeHead(200, { 'Content-Type': type }).end(content)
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
      '--dart-define=LEAFLET_ORIGIN=http://127.0.0.1:' + server.address().port,
      '--file-reporter=json:' + process.argv[3],
      'test/leaflet_chrome.dart',
    ],
    { stdio: 'inherit' },
  )
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
