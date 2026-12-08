// The WASM engine uses the exact same PGlite dependency as the TypeScript bond.
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const [path, directory] = process.argv.slice(1)
const db = await PGlite.create({ dataDir: directory })
const server = new PGLiteSocketServer({ db, path, maxConnections: 1 })
try {
  await server.start()
  process.stdout.write('ready\n')
  process.stdin.resume()
  await new Promise((resolve) => process.stdin.once('end', resolve))
} finally {
  // The socket adapter clears its transaction when each connection detaches.
  while (server.getStats().activeConnections > 0) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await server.stop()
  await db.close()
}
