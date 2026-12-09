import { readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const quoteIdentifier = (name) => `"${name.replaceAll('"', '""')}"`

async function tableCounts(database) {
  const { rows } = await database.query(`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'S') AND n.nspname <> 'information_schema'
       AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1, 2`)
  const counts = Object.create(null)
  for (const { schema, name, kind } of rows) {
    const relation = `${quoteIdentifier(schema)}.${quoteIdentifier(name)}`
    const sequence = kind === 'S'
    const query = sequence
      ? `SELECT CASE WHEN is_called THEN last_value::text ELSE 'unused' END AS n FROM ${relation}`
      : `SELECT count(*)::text AS n FROM ${relation}`
    const result = await database.query(query)
    counts[sequence ? `sequence ${relation}` : relation] = result.rows[0].n
  }
  return counts
}

export async function captureDataDirectory(database, destination) {
  const version = await database.query("SELECT current_setting('server_version') AS version")
  const tables = await tableCounts(database)
  await database.exec('CHECKPOINT')
  const archive = await database.dumpDataDir('gzip')
  if (!archive.size) throw new Error('Empty PGlite data directory dump')
  await writeFile(destination, new Uint8Array(await archive.arrayBuffer()), { mode: 0o600 })
  return { tables, postgresVersion: version.rows[0].version }
}

async function runArchiveTool(action, dataDirectory, artifact, packages) {
  const require = createRequire(resolve(packages, 'package.json'))
  const { PGlite } = require('@electric-sql/pglite')
  const options = action === 'load' ? { loadDataDir: new Blob([await readFile(artifact)]) } : {}
  const database = new PGlite(dataDirectory, options)
  try {
    await database.waitReady
    if (action === 'capture') return await captureDataDirectory(database, artifact)
    if (action === 'load') return { tables: await tableCounts(database) }
    throw new Error('Invalid PGlite archive tool action')
  } finally {
    await database.close()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.stdout.write(JSON.stringify(await runArchiveTool(...process.argv.slice(2))))
  } catch {
    process.exitCode = 1
  }
}
