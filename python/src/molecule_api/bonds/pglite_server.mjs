import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'

import { captureDataDirectory } from './pglite_archive.mjs'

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

process.once('SIGINT', close)
process.once('SIGTERM', close)
process.stdout.write('ready\n')

const input = createInterface({ input: process.stdin })
for await (const line of input) {
  try {
    const request = JSON.parse(line)
    if (request.action !== 'archive' || typeof request.destination !== 'string') {
      throw new Error('Invalid PGlite control request')
    }
    const result = await captureDataDirectory(database, request.destination)
    process.stdout.write(JSON.stringify(result) + '\n')
  } catch {
    process.stdout.write('{"error":"PGlite archive failed"}\n')
  }
}
await close()
