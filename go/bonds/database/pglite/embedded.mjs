import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const [dataDir, path, options] = process.argv.slice(1)
const { contribExtensions = [], relaxedDurability = false, vector = false } = JSON.parse(options)
const extensions = Object.fromEntries(
  await Promise.all(
    contribExtensions.map(async (name) => {
      const module = await import(`@electric-sql/pglite/contrib/${name}`)
      if (!module[name]) throw new Error('Invalid PGlite extension module')
      return [name, module[name]]
    }),
  ),
)
if (vector) {
  const module = await import('@electric-sql/pglite-pgvector')
  if (!module.vector) throw new Error('Invalid PGlite vector extension module')
  extensions.vector = module.vector
}
const db = await PGlite.create({ dataDir, extensions, relaxedDurability })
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
