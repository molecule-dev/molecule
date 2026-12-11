import assert from 'node:assert/strict'

import { connectRemote } from '@molecule/api-database-remote'

const target = new URL(process.env.MOLECULE_TEST_MYSQL_REMOTE_URL)
assert.match(target.pathname, /^\/rust-inspect-mysql-[a-zA-Z0-9]+$/)
assert.match(target.hostname, /^127\.0\.0\.1$/)
const schema = target.pathname.slice(1)
const remote = await connectRemote(
  { type: 'mysql', url: target.href, readonly: true },
  {},
  { allowPrivateNetworks: true },
)
try {
  const schemas = (await remote.listSchemas()).filter((entry) => entry.name === schema)
  const tables = await remote.listTables()
  const archive = await remote.describeTable(schema, 'archive')
  const view = await remote.describeTable(schema, 'summary')
  const sql = 'SELECT id, title, enabled, sampled, payload FROM archive WHERE id > ? ORDER BY id'
  const rows = await remote.runQuery(sql, [0], { maxRows: 1 })
  const empty = await remote.runQuery(sql, [99])
  delete rows.executionTimeMs
  delete empty.executionTimeMs
  process.stdout.write(JSON.stringify({ schemas, tables, archive, view, rows, empty }))
} finally {
  await remote.disconnect()
}
