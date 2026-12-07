import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const [socketPath, dataDir, packages] = process.argv.slice(2)
const require = createRequire(resolve(packages, 'package.json'))
const { PGlite } = require('@electric-sql/pglite')
const { PGLiteSocketServer } = require('@electric-sql/pglite-socket')

const database = new PGlite(dataDir)
await database.waitReady
const server = new PGLiteSocketServer({ db: database, path: socketPath, maxConnections: 1 })
await server.start()

let closing = false
async function close() {
  if (closing) return
  closing = true
  try {
    await server.stop()
    await database.close()
    process.exit(0)
  } catch {
    process.exit(1)
  }
}

process.stdin.resume()
process.stdin.on('end', close)
process.once('SIGINT', close)
process.once('SIGTERM', close)
process.stdout.write('ready\n')
