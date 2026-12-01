import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

import { afterAll, beforeAll, describe } from 'vitest'

import { describePoolContract } from '../../../conformance/pool-contract.js'
import { createPool } from '../pool.js'
import type { D1PreparedStatementLike } from '../types.js'

describe('D1 with a SQLite-backed local binding', () => {
  let db: DatabaseSync
  beforeAll(() => {
    db = new DatabaseSync(':memory:')
  })
  afterAll(() => db.close())

  function prepare(sql: string, values: SQLInputValue[] = []): D1PreparedStatementLike {
    return {
      bind: (...params) => prepare(sql, params as SQLInputValue[]),
      async all<T>() {
        const totalChanges = () => Number(db.prepare('SELECT total_changes() AS n').get()?.n)
        const before = totalChanges()
        const results = db.prepare(sql).all(...values) as T[]
        return { results, meta: { changes: totalChanges() - before } }
      },
      async run() {
        return { meta: { changes: Number(db.prepare(sql).run(...values).changes) } }
      },
    }
  }

  describePoolContract({
    open: () => createPool({ database: { prepare } }),
    interactive: false,
    questionParameters: true,
    dollarQuotes: false,
    returning: true,
  })
})
