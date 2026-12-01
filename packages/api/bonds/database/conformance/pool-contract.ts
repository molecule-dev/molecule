import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type {
  DatabaseConnection,
  DatabasePool,
  DataStore,
  QueryResult,
} from '@molecule/api-database'
import { setPool, withTransaction } from '@molecule/api-database'

interface PoolContract {
  open: () => DatabasePool
  interactive: boolean
  questionParameters: boolean
  dollarQuotes: boolean
  returning: boolean
  createStore?: (pool: DatabasePool) => DataStore
}

/** Exercise the same public queries and transaction outcomes on each SQL engine. */
export function describePoolContract(contract: PoolContract): void {
  describe('database pool conformance', () => {
    const table = 'bond_test_' + randomUUID().replaceAll('-', '')
    let pool: DatabasePool
    let created = false

    beforeAll(async () => {
      pool = contract.open()
      await pool.query(`CREATE TABLE ${table} (id INTEGER PRIMARY KEY)`)
      created = true
    })

    beforeEach(async () => {
      setPool(pool)
      await pool.query(`DELETE FROM ${table}`)
    })

    afterAll(async () => {
      try {
        if (created) await pool.query(`DROP TABLE ${table}`)
      } finally {
        await pool?.end()
      }
    })

    const insert = (id: number): Promise<QueryResult> =>
      pool.query(`INSERT INTO ${table} (id) VALUES ($1)`, [id])
    const rows = async (): Promise<{ id: number }[]> =>
      (await pool.query<{ id: number }>(`SELECT id FROM ${table} ORDER BY id`)).rows

    const checkBinding = async (connection: Pick<DatabaseConnection, 'query'>): Promise<void> => {
      const result = await connection.query(
        `SELECT id, 'it''s $9 ? ::text' AS marker FROM ${table}
          WHERE id >= $2 /* ? $6 */ AND id < $1 -- $5 ?
          AND id <> $1`,
        [3, 2],
      )
      expect(result.rows).toEqual([{ id: 2, marker: "it's $9 ? ::text" }])
      expect(result.rowCount).toBe(1)
    }

    it('binds only SQL parameters on the pool and on a checked-out connection', async () => {
      await pool.query(`INSERT INTO ${table} VALUES (1), (2), (3)`)
      await checkBinding(pool)
      const connection = await pool.connect()
      try {
        await checkBinding(connection)
      } finally {
        connection.release()
      }
    })

    if (contract.questionParameters) {
      it('binds a native question parameter alongside literal and commented question marks', async () => {
        await insert(7)
        const result = await pool.query(
          `SELECT '?' AS marker, id FROM ${table} WHERE /* ? */ id = ?`,
          [7],
        )
        expect(result.rows).toEqual([{ marker: '?', id: 7 }])
      })
    }

    if (contract.dollarQuotes) {
      it('binds beside a cast while preserving both forms of dollar quotation', async () => {
        const result = await pool.query(
          "SELECT $body$It's $2 ? ::int$body$ AS marker, $$? $3$$ AS plain, $1::integer AS id",
          [5],
        )
        expect(result.rows).toEqual([{ marker: "It's $2 ? ::int", plain: '? $3', id: 5 }])
      })
    }

    if (contract.returning) {
      it('returns the affected rows and their count for insert, update and delete', async () => {
        const inserted = await pool.query(`INSERT INTO ${table} VALUES ($1) RETURNING id`, [4])
        expect(inserted).toMatchObject({ rows: [{ id: 4 }], rowCount: 1 })
        const updated = await pool.query(
          `UPDATE ${table} SET id = $1 WHERE id = $2 RETURNING id`,
          [6, 4],
        )
        expect(updated).toMatchObject({ rows: [{ id: 6 }], rowCount: 1 })
        const deletion = `DELETE FROM ${table} WHERE id = $1 RETURNING id`
        expect(await pool.query(deletion, [6])).toMatchObject({ rows: [{ id: 6 }], rowCount: 1 })
        expect(await pool.query(deletion, [6])).toMatchObject({ rows: [], rowCount: 0 })
      })
    }

    if (!contract.interactive) {
      it('rejects interactive transactions before the callback writes', async () => {
        expect(pool.transaction).toBeUndefined()
        await expect(withTransaction(() => insert(1))).rejects.toThrow(/interactive transactions/)
        expect(await rows()).toEqual([])
      })
      return
    }

    const { createStore } = contract
    if (createStore) {
      it('does not cache a column that only existed in a rolled-back transaction', async () => {
        const name = table + '_schema'
        const store = createStore(pool)
        const failure = new Error('cancel schema change')
        await pool.query(`CREATE TABLE ${name} (label TEXT)`)
        try {
          await expect(
            withTransaction(async () => {
              await pool.query(`ALTER TABLE ${name} ADD COLUMN id TEXT`)
              const inserted = await store.create<{ id: string }>(name, { label: 'temporary' })
              expect(inserted.data?.id).toBeTypeOf('string')
              throw failure
            }),
          ).rejects.toBe(failure)
          expect((await store.create(name, { label: 'permanent' })).data).toEqual({
            label: 'permanent',
          })
        } finally {
          await pool.query(`DROP TABLE ${name}`)
        }
      })
    }

    it('rolls back nested and outer writes on callback failure and accepts the next transaction', async () => {
      const failure = new Error('cancel both writes')
      await expect(
        withTransaction(async () => {
          await insert(1)
          await withTransaction(async () => {
            await insert(2)
            throw failure
          })
        }),
      ).rejects.toBe(failure)
      expect(await rows()).toEqual([])
      await withTransaction(() => insert(3))
      expect(await rows()).toEqual([{ id: 3 }])
    })

    it('abandons an unfinished transaction without exposing its writes or reusing its handle', async () => {
      if (!pool.transaction) throw new Error('This provider declares interactive transactions')
      const tx = await pool.transaction()
      await tx.query(`INSERT INTO ${table} VALUES ($1)`, [1])
      tx.release()
      try {
        await expect(tx.query(`INSERT INTO ${table} VALUES (2)`)).rejects.toThrow()
        await expect(tx.commit()).rejects.toThrow()
        await withTransaction(() => insert(3))
        expect(await rows()).toEqual([{ id: 3 }])
      } finally {
        await tx.rollback()
      }
    })

    it('releases a connection with an open manual transaction without leaking its writes', async () => {
      const connection = await pool.connect()
      try {
        await connection.query('BEGIN')
        await connection.query(`INSERT INTO ${table} VALUES ($1)`, [8])
      } finally {
        connection.release()
      }
      await expect(connection.query('SELECT 1')).rejects.toThrow()
      await withTransaction(() => insert(9))
      expect(await rows()).toEqual([{ id: 9 }])
    })
  })
}
