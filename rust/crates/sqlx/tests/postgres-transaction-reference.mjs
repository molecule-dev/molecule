import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const [modulePath] = process.argv.slice(2)
const connectionString = process.env.MOLECULE_TEST_POSTGRESQL_URL
assert.ok(new URL(connectionString).pathname.startsWith('/rust-'))
const { createPool } = await import(pathToFileURL(modulePath))
const pool = createPool({ connectionString, max: 1 })
const table = `"rust-${randomUUID()}"`
const insert = `INSERT INTO ${table} VALUES ($1)`
const read = () => pool.query(`SELECT id FROM ${table} ORDER BY id`).then(({ rows }) => rows)

try {
  await pool.query(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`)
  try {
    for (const sql of ['BEGIN', '/* rust /* nested */ comment */ ; sTArT TRANSACTION']) {
      await assert.rejects(pool.query(sql), /use pool\.connect\(\) or withTransaction\(\)/i)
    }
    assert.deepEqual((await pool.query('SELECT $$BEGIN; START TRANSACTION$$ AS literal')).rows, [
      { literal: 'BEGIN; START TRANSACTION' },
    ])

    const abandoned = await pool.connect()
    try {
      await abandoned.query('-- rust manual transaction\nBEGIN WORK')
      await abandoned.query(insert, [1])
    } finally {
      abandoned.release()
    }
    await assert.rejects(abandoned.query('SELECT 1'), /released connection/)
    assert.deepEqual(await read(), [])

    const failed = await pool.connect()
    try {
      await failed.query('START TRANSACTION')
      await failed.query(insert, [2])
      await assert.rejects(failed.query(insert, [2]), { code: '23505' })
    } finally {
      failed.release()
    }
    assert.deepEqual(await read(), [])

    const committed = await pool.connect()
    try {
      await committed.query('BEGIN')
      await committed.query(insert, [3])
      await committed.query('COMMIT')
    } finally {
      committed.release()
    }
    assert.deepEqual(await read(), [{ id: 3 }])
  } finally {
    await pool.query(`DROP TABLE ${table}`)
  }
} catch {
  process.stderr.write('Published PostgreSQL transaction assertions failed.\n')
  process.exitCode = 1
} finally {
  await pool.end().catch(() => {
    process.stderr.write('Published PostgreSQL pool cleanup failed.\n')
    process.exitCode = 1
  })
}
