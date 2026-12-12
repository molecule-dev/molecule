import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const dir = process.argv[2]
const versions = JSON.parse(
  readFileSync('../../../packages/app/bonds/markdown/marked/package.json'),
).dependencies
for (const name of ['marked', 'marked-footnote']) {
  assert.equal(JSON.parse(readFileSync(join(dir, name, 'package.json'))).version, versions[name])
}
const scripts = new Map([
  ['/marked.js', readFileSync(join(dir, 'marked/lib/marked.umd.js'))],
  ['/footnote.js', readFileSync(join(dir, 'marked-footnote/dist/index.umd.js'))],
])
const server = createServer((req, res) => {
  if (!scripts.has(req.url)) return res.writeHead(404).end()
  res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(scripts.get(req.url))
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
      '--dart-define=MARKED_ORIGIN=http://127.0.0.1:' + server.address().port,
      '--file-reporter=json:' + process.argv[3],
      'test/marked_chrome.dart',
    ],
    { stdio: 'inherit' },
  )
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
