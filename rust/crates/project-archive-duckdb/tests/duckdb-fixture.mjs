import assert from 'node:assert/strict'

import { DuckDBInstance } from '@duckdb/node-api'

const [action, filename] = process.argv.slice(1)
const database = await DuckDBInstance.create(filename)
const connection = await database.connect()
try {
  if (action === 'seed') {
    await connection.run('CREATE TABLE rust_items (value INTEGER PRIMARY KEY)')
    await connection.run('INSERT INTO rust_items VALUES (42), (91)')
    await connection.run('CHECKPOINT')
  } else {
    assert.equal(action, 'verify')
    const result = await connection.runAndReadAll('SELECT value FROM rust_items ORDER BY value')
    assert.deepEqual(result.getRows(), [[42], [91]])
  }
} finally {
  connection.closeSync()
  database.closeSync()
}
