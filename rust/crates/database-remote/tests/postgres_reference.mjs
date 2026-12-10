import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const modulePath = process.env.MOLECULE_TEST_POSTGRES_REMOTE_JS_MODULE
const { createPgRemoteDb } = await import(pathToFileURL(modulePath))
const { Pool } = createRequire(modulePath)('pg')
const db = createPgRemoteDb(
  new Pool({ connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL, max: 2 }),
  true,
)
try {
  const query = await db.runQuery(
    `SELECT n::int4 AS n, n::bigint + 9007199254740992 AS large,
            n::numeric / 10 AS decimal, $1::text AS label, decode('ff00', 'hex') AS bytes,
            0.000::numeric AS zero, -123456789012345678901234567890.0000123400::numeric AS precise,
            'NaN'::numeric AS nan, 'Infinity'::numeric AS infinity, '-Infinity'::numeric AS negative_infinity
     FROM generate_series(1, 3) n`,
    ['rust-typed'],
    { maxRows: 2 },
  )
  delete query.executionTimeMs
  const empty = await db.runQuery('SELECT 1::int AS n WHERE FALSE')
  delete empty.executionTimeMs
  const tables = await db.listTables('rust_inspect_published')
  const table = await db.describeTable('rust_inspect_published', 'archive')
  const schemas = (await db.listSchemas()).filter(({ name }) => name === 'rust_inspect_published')
  process.stdout.write(JSON.stringify({ query, empty, tables, table, schemas }))
} finally {
  await db.disconnect()
}
