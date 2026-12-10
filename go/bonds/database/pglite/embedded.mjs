import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const [directory, path] = process.argv.slice(1)
const db = directory === 'memory://' ? await PGlite.create() : await PGlite.create(directory)
const server = new PGLiteSocketServer({ db, path, maxConnections: 1 })
let closing
const stop = () => {
  closing ??= (async () => {
    try {
      await server.stop()
      await db.close()
      process.exit(0)
    } catch (_error) {
      process.exit(1)
    }
  })()
}
process.stdin.once('end', stop)
process.once('SIGTERM', stop)
await server.start()
process.stdout.write('ready\n')
process.stdin.resume()
