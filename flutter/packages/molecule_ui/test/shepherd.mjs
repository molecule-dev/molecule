import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const dir = process.argv[2]
const versions = JSON.parse(
  readFileSync('../../../packages/app/bonds/tour/shepherd/package.json'),
).dependencies
for (const name of ['shepherd.js']) {
  assert.equal(JSON.parse(readFileSync(join(dir, name, 'package.json'))).version, versions[name])
}

const files = new Map([
  ['/shepherd.mjs', readFileSync(join(dir, 'shepherd.js/dist/js/shepherd.mjs'))],
  ['/shepherd.css', readFileSync(join(dir, 'shepherd.js/dist/css/shepherd.css'))],
  [
    '/shepherd-global.mjs',
    Buffer.from("import Shepherd from './shepherd.mjs';\nglobalThis.Shepherd = Shepherd;\n"),
  ],
])

const server = createServer((req, res) => {
  const content = files.get(req.url)
  if (!content) return res.writeHead(404).end()
  const type = req.url.endsWith('.css') ? 'text/css' : 'application/javascript'
  res
    .writeHead(200, {
      'Content-Type': type,
      'Access-Control-Allow-Origin': '*',
    })
    .end(content)
})

server.listen(0, '127.0.0.1')
await once(server, 'listening')

try {
  const args = [
    'test',
    '--no-pub',
    '--platform',
    'chrome',
    '--dart-define=SHEPHERD_ORIGIN=http://127.0.0.1:' + server.address().port,
  ]
  if (process.argv[3]) {
    args.push('--file-reporter=json:' + process.argv[3])
  }
  args.push('test/shepherd_chrome.dart')
  const child = spawn('flutter', args, { stdio: 'inherit' })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
