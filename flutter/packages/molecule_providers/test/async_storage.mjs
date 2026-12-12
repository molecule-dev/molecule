import { createRequire } from 'node:module'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const dir = process.argv[2]
const require = createRequire(join(dir, 'fixture.cjs'))
const { buildSync } = require('esbuild')
const library = join(dir, '@react-native-async-storage/async-storage')
assert.equal(JSON.parse(readFileSync(join(library, 'package.json'))).version, '2.2.0')
const { outputFiles } = buildSync({
  entryPoints: [join(library, 'lib/module/AsyncStorage.js')],
  bundle: true,
  format: 'iife',
  globalName: 'AsyncStorageModule',
  platform: 'browser',
  write: false,
})
const scripts = new Map([['/storage.js', outputFiles[0].contents]])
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
      '--dart-define=ASYNC_STORAGE_ORIGIN=http://127.0.0.1:' + server.address().port,
      '--file-reporter=json:' + process.argv[3],
      'test/async_storage_chrome.dart',
    ],
    { stdio: 'inherit' },
  )
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
