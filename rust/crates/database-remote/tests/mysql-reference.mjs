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
  process.stdout.write(JSON.stringify({ schemas, tables, archive, view }))
} finally {
  await remote.disconnect()
}
