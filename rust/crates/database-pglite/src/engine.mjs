// The WASM engine uses the exact same PGlite dependency as the TypeScript bond.
import { writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'

import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'

const [path, directory] = process.argv.slice(1)
const db = await PGlite.create({ dataDir: directory })
const server = new PGLiteSocketServer({ db, path, maxConnections: 1 })
try {
  await server.start()
  process.stdout.write('ready\n')
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!line) continue
    let reply
    try {
      const request = JSON.parse(line)
      if (request.cmd === 'exec' && typeof request.sql === 'string') {
        const results = await db.exec(request.sql)
        if (db.isInTransaction()) {
          await db.exec('ROLLBACK')
          reply = { ok: false, error: 'query_failed', code: '25P01' }
        } else {
          const last = results[results.length - 1]
          const rowCount =
            typeof last?.affectedRows === 'number'
              ? last.affectedRows
              : Array.isArray(last?.rows)
                ? last.rows.length
                : null
          reply = { ok: true, rowCount }
        }
      } else if (request.cmd === 'dump' && typeof request.outPath === 'string') {
        await db.exec('CHECKPOINT')
        const blob = await db.dumpDataDir('gzip')
        const bytes = new Uint8Array(await blob.arrayBuffer())
        if (bytes.byteLength === 0) {
          throw new Error('empty dump')
        }
        if (typeof request.maxBytes === 'number' && bytes.byteLength > request.maxBytes) {
          reply = { ok: false, error: 'size_limit' }
        } else {
          await writeFile(request.outPath, bytes, { mode: 0o600 })
          reply = { ok: true, bytes: bytes.byteLength }
        }
      } else {
        reply = { ok: false, error: 'invalid_command' }
      }
    } catch (error) {
      if (db.isInTransaction()) {
        try {
          await db.exec('ROLLBACK')
        } catch {
          // Best-effort cleanup of an aborted transaction.
        }
      }
      const code =
        error && typeof error === 'object' && typeof error.code === 'string' ? error.code : null
      reply = { ok: false, error: 'query_failed', code }
    }
    process.stdout.write(`${JSON.stringify(reply)}\n`)
  }
} finally {
  // The socket adapter clears its transaction when each connection detaches.
  while (server.getStats().activeConnections > 0) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await server.stop()
  await db.close()
}
