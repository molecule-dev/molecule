import { beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { setPool, withTransaction } from '@molecule/api-database'

import { createPool } from '../pool.js'
import { createProvider } from '../provider.js'
import type { D1DatabaseLike, D1PreparedStatementLike } from '../types.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

// D1 differs from better-sqlite3 in exactly two ways that matter: it is async,
// and it uses `?` placeholders with a bind()/all() shape. These cover that
// seam — plus the two places where pretending to support something absent
// would silently corrupt data (transactions) or produce a useless error
// (a missing binding).

interface Call {
  sql: string
  values: unknown[]
}

/** A fake D1 binding that records what it was asked to run. */
function fakeD1(rows: Record<string, unknown>[] = [], meta?: { changes?: number }) {
  const calls: Call[] = []
  const database: D1DatabaseLike = {
    prepare(sql: string): D1PreparedStatementLike {
      const call: Call = { sql, values: [] }
      const statement: D1PreparedStatementLike = {
        bind(...values: unknown[]) {
          call.values = values
          return statement
        },
        async all<T>() {
          calls.push(call)
          return { results: rows as T[], meta }
        },
        async run() {
          calls.push(call)
          return { meta }
        },
      }
      return statement
    },
  }
  return { database, calls }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createPool', () => {
  it('preserves SQL literals, quoted identifiers and comments when binding RETURNING', async () => {
    const { database, calls } = fakeD1([{ answer: 42 }], { changes: 1 })
    const query = "INSERT INTO t VALUES ('$2?', $1) /* $9 */ RETURNING id AS [name$1]"
    expect(await createPool({ database }).query(query, [42])).toEqual({
      rows: [{ answer: 42 }],
      rowCount: 1,
    })
    expect(calls).toEqual([{ sql: query.replace(', $1)', ', ?)'), values: [42] }])
  })

  it('counts SELECT result rows when D1 reports zero changes', async () => {
    const { database } = fakeD1([{ n: 1 }, { n: 2 }], { changes: 0 })
    expect((await createPool({ database }).query('SELECT n FROM t')).rowCount).toBe(2)
  })

  it('refuses interactive transactions before any callback work runs', async () => {
    const { database, calls } = fakeD1()
    const pool = createPool({ database })
    setPool(pool)
    const callback = vi.fn(async () => pool.query('INSERT INTO t VALUES (1)'))
    await expect(withTransaction(callback)).rejects.toThrow(/no interactive transactions/)
    expect(callback).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('keeps the original error, code and cause and reports a safe query failure', async () => {
    const cause = new Error('row data')
    const failure = Object.freeze(
      Object.assign(new Error('driver message', { cause }), {
        code: 'SQLITE_CONSTRAINT_UNIQUE',
      }),
    )
    const database: D1DatabaseLike = {
      prepare() {
        throw failure
      },
    }
    const connection = await createPool({ database }).connect()
    await expect(connection.query('SELECT $1', ['private'])).rejects.toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-d1',
      operation: 'query',
      error: expect.objectContaining({ name: 'SQLITE_CONSTRAINT_UNIQUE' }),
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toMatch(
      /row data|driver message|private|SELECT/,
    )
  })
  it('converts $1 placeholders to SQLite ? before binding', async () => {
    const { database, calls } = fakeD1([{ id: 'a' }])
    const pool = createPool({ database })

    await pool.query('SELECT * FROM t WHERE id = $1 AND name = $2', ['a', 'b'])

    expect(calls[0].sql).toBe('SELECT * FROM t WHERE id = ? AND name = ?')
    expect(calls[0].values).toEqual(['a', 'b'])
  })

  it('returns rows and a row count', async () => {
    const { database } = fakeD1([{ id: 'a' }, { id: 'b' }])
    const pool = createPool({ database })

    const result = await pool.query('SELECT * FROM t')

    expect(result.rows).toHaveLength(2)
    expect(result.rowCount).toBe(2)
  })

  it('prefers D1s reported change count for writes', async () => {
    const { database } = fakeD1([], { changes: 3 })
    const pool = createPool({ database })

    const result = await pool.query('DELETE FROM t')

    expect(result.rowCount).toBe(3)
  })

  it('coerces booleans the way the shared SQLite dialect stores them', async () => {
    const { database, calls } = fakeD1()
    const pool = createPool({ database })

    await pool.query('INSERT INTO t (flag) VALUES ($1)', [true])

    // SQLite has no boolean type; binding a raw `true` throws in better-sqlite3
    // and is a silent type mismatch in D1.
    expect(calls[0].values[0]).not.toBe(true)
    expect([1, '1']).toContain(calls[0].values[0])
  })

  it('names the failing statement, and never the bound values (X0 flash-m89)', async () => {
    // The engine errors D1 surfaces carry a code and nothing else, so the statement has to come
    // from the pool: m89 spent 38 s grepping the app for which table an insert was aimed at.
    const database: D1DatabaseLike = {
      prepare(): D1PreparedStatementLike {
        return {
          bind() {
            return this
          },
          async all() {
            throw new Error('datatype mismatch')
          },
        } as unknown as D1PreparedStatementLike
      },
    }
    const pool = createPool({ database })
    const secret = 'a-comment-nobody-should-log'
    const error = await pool
      .query('INSERT INTO "conduit_comments" ("id", "body") VALUES ($1, $2)', [7, secret])
      .then(
        () => {
          throw new Error('expected the query to reject')
        },
        (thrown: Error & { sql?: string }) => thrown,
      )

    expect(error.message).toContain('datatype mismatch')
    expect(error.message).toContain(
      '— in: INSERT INTO "conduit_comments" ("id", "body") VALUES (?, ?)',
    )
    expect(error.sql).toBe('INSERT INTO "conduit_comments" ("id", "body") VALUES (?, ?)')
    // The values the caller was storing are in neither — they are user data.
    expect(error.message).not.toContain(secret)
  })

  it('throws a directive error when the binding is missing', () => {
    expect(() => createPool({ database: undefined as unknown as D1DatabaseLike })).toThrow(
      /must be a D1 binding/,
    )
  })

  it('does NOT expose transaction(), because D1 has no interactive transactions', () => {
    const { database } = fakeD1()
    const pool = createPool({ database })

    // Absent, not a no-op: a fake rollback that reports success is worse than
    // a capability the caller can detect and route around.
    expect(pool.transaction).toBeUndefined()
  })

  it('treats release() as a no-op so pooling-shaped code still works', async () => {
    const { database } = fakeD1()
    const pool = createPool({ database })

    const connection = await pool.connect()

    expect(() => connection.release()).not.toThrow()
    await expect(pool.end()).resolves.toBeUndefined()
  })
})

describe('createProvider', () => {
  it('returns a DataStore that runs the shared SQLite dialect against D1', async () => {
    const { database, calls } = fakeD1([{ id: 'a', name: 'row' }])
    const store = createProvider({ database })

    const found = await store.findById('widgets', 'a')

    expect(found).toEqual({ id: 'a', name: 'row' })
    // Proof the dialect came from the sqlite bond rather than being reimplemented:
    // it emits `?` placeholders and a normal SELECT against the table.
    expect(calls.at(-1)?.sql).toContain('widgets')
    expect(calls.at(-1)?.sql).not.toContain('$1')
  })
})
