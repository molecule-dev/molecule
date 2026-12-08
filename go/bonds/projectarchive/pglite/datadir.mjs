import { PGlite } from '@electric-sql/pglite'

function identifier(name) {
  return '"' + name.replaceAll('"', '""') + '"'
}

async function metadata(db) {
  const { rows } = await db.query(`
    SELECT n.nspname AS schema, c.relname AS name, c.relkind::text AS kind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'S') AND n.nspname <> 'information_schema'
       AND LEFT(n.nspname, 3) <> 'pg_'
     ORDER BY 1, 2
  `)
  const tables = Object.create(null)
  for (const { schema, name, kind } of rows) {
    const relation = identifier(schema) + '.' + identifier(name)
    if (kind === 'S') {
      const result = await db.query(
        `SELECT CASE WHEN is_called THEN last_value::text ELSE 'unused' END AS n FROM ${relation}`,
      )
      tables['sequence ' + relation] = result.rows[0].n
    } else {
      const result = await db.query(`SELECT count(*)::text AS n FROM ${relation}`)
      tables[relation] = result.rows[0].n
    }
  }
  const result = await db.query("SELECT current_setting('server_version') AS version")
  return { tables, version: result.rows[0].version }
}

async function capture(directory) {
  const db = await PGlite.create(directory)
  let header
  let dump
  try {
    header = await metadata(db)
    await db.exec('CHECKPOINT')
    dump = await db.dumpDataDir('gzip')
  } finally {
    await db.close()
  }
  process.stdout.write(JSON.stringify(header) + '\n')
  process.stdout.write(Buffer.from(await dump.arrayBuffer()))
}

async function load(directory) {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const db = await PGlite.create(directory || 'memory://', { loadDataDir: new Blob(chunks) })
  let header
  try {
    header = await metadata(db)
  } finally {
    await db.close()
  }
  process.stdout.write(JSON.stringify(header))
}

const [action, directory] = process.argv.slice(1)
if (action === 'dump') await capture(directory)
else if (action === 'load') await load(directory)
else process.exitCode = 1
