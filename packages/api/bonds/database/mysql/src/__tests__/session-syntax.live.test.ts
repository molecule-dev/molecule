import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { DatabasePool } from '@molecule/api-database'

import { createPool } from '../provider.js'

const server = process.env.MOLECULE_TEST_MYSQL_URL
describe.runIf(server)('MySQL session-specific parameter syntax', () => {
  let pool: DatabasePool
  beforeAll(() => {
    const url = new URL(server!)
    url.searchParams.set('connectionLimit', '1')
    pool = createPool({ connectionString: url.toString() })
  })
  afterAll(() => pool.end())

  it('binds markers in active version comments and ignores markers in inactive ones', async () => {
    const sql = 'SELECT (2 /*!00000 + $1 */ /*!99999 + $9 */) AS id'
    expect((await pool.query(sql, [4])).rows).toEqual([{ id: 6 }])
    expect((await pool.query('SELECT (2 /*!00000 + ? */) AS id', [4])).rows).toEqual([{ id: 6 }])
  })

  it('uses the checked-out session quote mode and resets its transaction settings at release', async () => {
    const conn = await pool.connect()
    try {
      await conn.query("SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'")
      const sql = String.raw`SELECT 'C:\' AS path, CAST($1 AS SIGNED) AS id`
      expect((await conn.query(sql, [4])).rows).toEqual([{ path: 'C:\\', id: 4 }])
      await conn.query('SET autocommit = 0')
    } finally {
      conn.release()
    }
    expect((await pool.query('SELECT @@SESSION.autocommit AS enabled')).rows).toEqual([
      { enabled: 1 },
    ])
  })

  it('refuses to leave a raw transaction open on a standalone pooled connection', async () => {
    await expect(pool.query('BEGIN')).rejects.toThrow(/withTransaction/)
    expect((await pool.query('SELECT 1 AS id')).rows).toEqual([{ id: 1 }])
  })
})
