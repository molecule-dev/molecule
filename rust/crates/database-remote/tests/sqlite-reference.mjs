import assert from 'node:assert/strict'
import { basename, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { connectRemote } from '@molecule/api-database-remote'

const file = process.argv[2]
assert.match(basename(file), /^rust-.*\.sqlite$/)
assert.match(basename(dirname(file)), /^rust-remote-/)

function sqliteFactory(path, options) {
  const database = new DatabaseSync(path, { readOnly: options.readonly })
  return {
    prepare(source) {
      const statement = database.prepare(source)
      return {
        reader: statement.columns().length > 0,
        columns: () => statement.columns(),
        all: (...parameters) =>
          statement
            .all(...parameters)
            .map((row) =>
              Object.fromEntries(
                Object.entries(row).map(([key, value]) => [
                  key,
                  value instanceof Uint8Array ? Buffer.from(value) : value,
                ]),
              ),
            ),
      }
    },
    close: () => database.close(),
  }
}

const db = await connectRemote(
  { type: 'sqlite', url: file, readonly: true },
  { sqliteFactory },
  { sqliteRoots: [dirname(file)] },
)
const tables = await db.listTables()
const schemas = await db.listSchemas()
const archive = await db.describeTable('main', 'archive')
const query = await db.runQuery(
  'SELECT id, body, account, ? AS fixture_blob FROM archive ORDER BY id',
  [Buffer.from([1, 2])],
  { maxRows: 1 },
)
delete query.executionTimeMs
const errors = []
async function refusal(operation) {
  try {
    await operation()
  } catch (error) {
    assert.equal(typeof error.code, 'string')
    errors.push(error.code)
    return
  }
  throw new Error('fixture operation was unexpectedly accepted')
}
await refusal(() => db.describeTable('main', 'missing'))
await refusal(() => db.runQuery('INSERT INTO archive(id, body) VALUES (3, ?)', ['rust-ignored']))
await db.disconnect()
await db.disconnect()
await refusal(() => db.listTables())
process.stdout.write(JSON.stringify({ tables, schemas, archive, query, errors }))
