import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { setPool, withTransaction } from '@molecule/api-database'

import { TursoApiError, TursoNetworkError, TursoSqlError } from '../errors.js'
import { createPool } from '../pool.js'
import type { TursoQueryResult } from '../types.js'
import { createHranaServer, type HranaServer } from './hrana-server.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<typeof fetch>()
const ENV_KEYS = ['TURSO_DATABASE_URL', 'TURSO_AUTH_TOKEN', 'TURSO_BASE_URL'] as const
const savedEnv: Record<string, string | undefined> = {}
const PIPELINE = 'https://db-org.turso.io/v2/pipeline'
const PRAGMA = {
  type: 'execute',
  stmt: { sql: 'PRAGMA foreign_keys = ON', args: [], want_rows: false },
}

let server: HranaServer

/** Point the stubbed fetch at a fresh fake server. */
function useServer(options?: Parameters<typeof createHranaServer>[0]): HranaServer {
  server?.close()
  server = createHranaServer({ token: 'tok', ...options })
  mockFetch.mockImplementation(server.handle)
  return server
}

const bodies = () => server.requests.map((request) => request.body)

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  delete process.env.TURSO_BASE_URL
  process.env.TURSO_DATABASE_URL = 'libsql://db-org.turso.io'
  process.env.TURSO_AUTH_TOKEN = 'tok'
  useServer()
})

afterEach(() => {
  server.close()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('pool.query (outside a transaction)', () => {
  it('opens, runs and closes a stream in one request with the bearer token', async () => {
    const pool = createPool()

    const result = await pool.query<{ n: number; s: string }>('SELECT $1 AS n, $2 AS s', [5, 'x'])

    expect(result).toMatchObject({
      rows: [{ n: 5, s: 'x' }],
      rowCount: 1,
      fields: [{ name: 'n' }, { name: 's' }],
    })
    expect(server.requests).toHaveLength(1)
    const [sent] = server.requests
    expect(sent.url).toBe(PIPELINE)
    expect(sent.method).toBe('POST')
    expect(sent.headers.authorization).toBe('Bearer tok')
    expect(sent.headers['content-type']).toBe('application/json')
    expect(sent.redirect).toBe('error')
    expect(sent.hasSignal).toBe(true)
    expect(sent.body).toEqual({
      baton: null,
      requests: [
        PRAGMA,
        {
          type: 'execute',
          stmt: {
            sql: 'SELECT ? AS n, ? AS s',
            args: [
              { type: 'integer', value: '5' },
              { type: 'text', value: 'x' },
            ],
            want_rows: true,
          },
        },
        { type: 'close' },
      ],
    })
    expect(server.openStreams()).toBe(0)
  })

  it('omits the foreign-keys pragma when configured off', async () => {
    await createPool({ foreignKeys: false }).query('SELECT 1')
    expect(bodies()[0].requests).toEqual([
      { type: 'execute', stmt: { sql: 'SELECT 1', args: [], want_rows: true } },
      { type: 'close' },
    ])
  })

  it('uses explicit config instead of the environment', async () => {
    delete process.env.TURSO_DATABASE_URL
    delete process.env.TURSO_AUTH_TOKEN
    await createPool({ url: 'libsql://other-org.turso.io', authToken: 'tok' }).query('SELECT 1')
    expect(server.requests[0].url).toBe('https://other-org.turso.io/v2/pipeline')
  })

  it('honours TURSO_BASE_URL over the database URL', async () => {
    process.env.TURSO_BASE_URL = 'http://127.0.0.1:8080'
    await createPool().query('SELECT 1')
    expect(server.requests[0].url).toBe('http://127.0.0.1:8080/v2/pipeline')
  })

  it('fails with the tagged config error, sending nothing, when the token is missing', async () => {
    delete process.env.TURSO_AUTH_TOKEN
    await expect(createPool().query('SELECT 1')).rejects.toMatchObject({
      statusCode: 503,
      errorKey: 'config.notConfigured',
    })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a BEGIN it could not keep open, before sending anything', async () => {
    const pool = createPool()
    await expect(pool.query('BEGIN')).rejects.toThrow(/Use withTransaction\(\)/)
    await expect(pool.query('/* tx */ savepoint a')).rejects.toThrow(/pool.connect\(\)/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('round-trips booleans, JSON, blobs, dates and 64-bit integers through real SQLite', async () => {
    const pool = createPool()
    await pool.query(
      'CREATE TABLE things (id TEXT PRIMARY KEY, done BOOLEAN, meta JSON, raw BLOB, at TEXT, big INTEGER)',
    )
    const at = new Date('2026-12-17T08:30:00.000Z')
    await pool.query('INSERT INTO things VALUES ($1, $2, $3, $4, $5, $6)', [
      'a',
      true,
      { tags: ['x'], n: 1 },
      Buffer.from([1, 2, 3]),
      at,
      9007199254740993n,
    ])

    const { rows } = await pool.query('SELECT * FROM things')

    expect(rows).toEqual([
      {
        id: 'a',
        done: true,
        meta: { tags: ['x'], n: 1 },
        raw: Buffer.from([1, 2, 3]),
        at: '2026-12-17T08:30:00.000Z',
        big: '9007199254740993',
      },
    ])
  })

  it('reports affected rows and the last inserted rowid for writes', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE counters (id INTEGER PRIMARY KEY, n INTEGER)')
    const inserted = (await pool.query(
      'INSERT INTO counters (n) VALUES (1), (2)',
    )) as TursoQueryResult
    expect(inserted).toMatchObject({ rows: [], rowCount: 2, lastInsertRowid: 2 })
    expect((await pool.query('UPDATE counters SET n = n + 1')).rowCount).toBe(2)
  })

  it('raises a SQL failure as TursoSqlError with the extended code, reporting no SQL or values', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE)')
    await pool.query('INSERT INTO users VALUES ($1, $2)', ['u1', 'private@example.com'])

    const error = await pool
      .query('INSERT INTO users VALUES ($1, $2)', ['u2', 'private@example.com'])
      .catch((thrown: unknown) => thrown)

    expect(error).toBeInstanceOf(TursoSqlError)
    expect(error).toMatchObject({
      code: 'SQLITE_CONSTRAINT_UNIQUE',
      hranaCode: 'SQLITE_CONSTRAINT',
      sql: 'INSERT INTO users VALUES (?, ?)',
    })
    expect(String(error)).toContain(
      'UNIQUE constraint failed: users.email — in: INSERT INTO users VALUES (?, ?)',
    )
    expect(String(error)).not.toContain('private@example.com')
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'database-turso',
      operation: 'query',
      error: { name: 'SQLITE_CONSTRAINT_UNIQUE' },
    })
    expect(JSON.stringify(vi.mocked(trackBondFailure).mock.calls)).not.toMatch(
      /private|INSERT|users/,
    )
  })

  it('raises an HTTP failure as TursoApiError and reports it', async () => {
    process.env.TURSO_AUTH_TOKEN = 'wrong'
    await expect(createPool().query('SELECT 1')).rejects.toMatchObject({
      name: 'TursoApiError',
      status: 401,
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        bond: 'database-turso',
        operation: 'query',
        error: { name: 'TursoHttp401' },
      }),
    )
  })

  it('raises a network failure as TursoNetworkError and reports it', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(createPool().query('SELECT 1')).rejects.toBeInstanceOf(TursoNetworkError)
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'query', error: { name: 'TursoNetworkError' } }),
    )
  })

  it('enforces foreign keys through the per-stream pragma', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE parents (id TEXT PRIMARY KEY)')
    await pool.query(
      'CREATE TABLE kids (id TEXT PRIMARY KEY, parent_id TEXT REFERENCES parents(id))',
    )
    await expect(pool.query("INSERT INTO kids VALUES ('k', 'missing')")).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
    })
    // Without the pragma the server's per-connection default (off) applies.
    await createPool({ foreignKeys: false }).query("INSERT INTO kids VALUES ('k', 'missing')")
    expect((await pool.query('SELECT COUNT(*) AS n FROM kids')).rows).toEqual([{ n: 1 }])
  })
})

describe('pool.transaction', () => {
  it('begins immediately on its own stream, chains the baton, and commits and closes in one request', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    server.requests.length = 0

    const tx = await pool.transaction!()
    await tx.query('INSERT INTO t VALUES ($1)', [1])
    await tx.query('INSERT INTO t VALUES ($1)', [2])
    await tx.commit()

    const sent = bodies()
    expect(sent.map((body) => body.requests.map((request) => request.type))).toEqual([
      ['execute', 'execute'],
      ['execute'],
      ['execute'],
      ['execute', 'close'],
    ])
    expect(sent[0]).toEqual({
      baton: null,
      requests: [
        PRAGMA,
        { type: 'execute', stmt: { sql: 'BEGIN IMMEDIATE', args: [], want_rows: true } },
      ],
    })
    expect(sent[1].baton).toMatch(/^baton-/)
    expect(sent[2].baton).not.toBe(sent[1].baton)
    expect(sent[3].requests[0]).toEqual({
      type: 'execute',
      stmt: { sql: 'COMMIT', args: [], want_rows: true },
    })
    expect(server.openStreams()).toBe(0)
    expect((await pool.query('SELECT id FROM t ORDER BY id')).rows).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('rolls back and closes in one request', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const tx = await pool.transaction!()
    await tx.query('INSERT INTO t VALUES (1)')
    await tx.rollback()

    expect(bodies().at(-1)?.requests).toEqual([
      { type: 'execute', stmt: { sql: 'ROLLBACK', args: [], want_rows: true } },
      { type: 'close' },
    ])
    expect(server.openStreams()).toBe(0)
    expect((await pool.query('SELECT * FROM t')).rows).toEqual([])
    await expect(tx.query('SELECT 1')).rejects.toThrow(/no longer active/)
    await expect(tx.commit()).rejects.toThrow(/no longer active/)
    await expect(tx.rollback()).resolves.toBeUndefined()
  })

  it('serialises concurrent statements inside one transaction (no stale baton)', async () => {
    const pool = createPool()
    setPool(pool)
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')

    await withTransaction(() =>
      Promise.all([1, 2, 3, 4, 5].map((id) => pool.query('INSERT INTO t VALUES ($1)', [id]))),
    )

    expect((await pool.query('SELECT COUNT(*) AS n FROM t')).rows).toEqual([{ n: 5 }])
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('routes pool.query inside withTransaction onto the transaction stream', async () => {
    const pool = createPool()
    setPool(pool)
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    server.requests.length = 0

    const result = await withTransaction(async () =>
      pool.query('INSERT INTO t VALUES (1) RETURNING id'),
    )

    expect(result).toMatchObject({ rows: [{ id: 1 }], rowCount: 1 })
    expect(bodies()[1].baton).toMatch(/^baton-/)
  })

  it('refuses to open a second transaction from inside one', async () => {
    const pool = createPool()
    setPool(pool)
    await expect(withTransaction(() => pool.transaction!())).rejects.toThrow(
      /Already inside a Turso transaction/,
    )
    await expect(withTransaction(() => pool.connect())).rejects.toThrow(
      /Already inside a Turso transaction/,
    )
  })

  it('follows a sticky base_url for the rest of the stream', async () => {
    useServer({ stickyBaseUrl: 'https://replica-7.turso.io' })
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    server.requests.length = 0

    const tx = await pool.transaction!()
    await tx.query('INSERT INTO t VALUES (1)')
    await tx.commit()

    expect(server.requests.map((request) => request.url)).toEqual([
      PIPELINE,
      'https://replica-7.turso.io/v2/pipeline',
      'https://replica-7.turso.io/v2/pipeline',
    ])
    expect((await pool.query('SELECT * FROM t')).rows).toEqual([{ id: 1 }])
  })

  it('fails clearly when the server ended the stream, and rolls back without a request', async () => {
    const pool = createPool()
    setPool(pool)
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')

    const failure = await withTransaction(async () => {
      await pool.query('INSERT INTO t VALUES (1)')
      server.expireAll()
      await pool.query('INSERT INTO t VALUES (2)')
    }).catch((thrown: unknown) => thrown)

    expect(failure).toBeInstanceOf(TursoApiError)
    expect(failure).toMatchObject({ status: 400, code: 'STREAM_EXPIRED' })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'TursoHttp400' }, detail: 'STREAM_EXPIRED' }),
    )
    const sentAfterFailure = server.requests.length
    expect((await pool.query('SELECT * FROM t')).rows).toEqual([])
    expect(server.requests.length).toBe(sentAfterFailure + 1)
  })

  it('names the ended stream on the next statement after an HTTP failure', async () => {
    const pool = createPool()
    const tx = await pool.transaction!()
    server.expireAll()
    await expect(tx.query('SELECT 1')).rejects.toBeInstanceOf(TursoApiError)
    await expect(tx.query('SELECT 1')).rejects.toThrow(/Turso stream has ended/)
    const sent = server.requests.length
    await tx.rollback()
    expect(server.requests.length).toBe(sent)
  })

  it('ends the stream after a network failure mid-transaction', async () => {
    const pool = createPool()
    const tx = await pool.transaction!()
    mockFetch.mockRejectedValueOnce(new TypeError('socket hang up'))
    await expect(tx.query('SELECT 1')).rejects.toBeInstanceOf(TursoNetworkError)
    await expect(tx.query('SELECT 1')).rejects.toThrow(/Turso stream has ended/)
  })

  it('keeps the transaction open after a failing statement, as SQLite does', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const tx = await pool.transaction!()
    await tx.query('INSERT INTO t VALUES (1)')
    // A primary-key clash reads "UNIQUE constraint failed: t.id", the code every duplicate check accepts.
    await expect(tx.query('INSERT INTO t VALUES (1)')).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_UNIQUE',
    })
    await tx.query('INSERT INTO t VALUES (2)')
    await tx.commit()
    expect((await pool.query('SELECT id FROM t ORDER BY id')).rows).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('raises a failed COMMIT and leaves nothing behind (the close rolls back)', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE parents (id INTEGER PRIMARY KEY)')
    await pool.query(
      'CREATE TABLE kids (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES parents(id) DEFERRABLE INITIALLY DEFERRED)',
    )
    const tx = await pool.transaction!()
    await tx.query('INSERT INTO kids VALUES (1, 99)')

    await expect(tx.commit()).rejects.toMatchObject({
      name: 'TursoSqlError',
      code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'commit',
        error: { name: 'SQLITE_CONSTRAINT_FOREIGNKEY' },
      }),
    )
    expect(server.openStreams()).toBe(0)
    expect((await pool.query('SELECT * FROM kids')).rows).toEqual([])
  })

  it('reports a BEGIN that the database refuses and closes the stream', async () => {
    const pool = createPool()
    const holder = await pool.transaction!()
    await expect(pool.transaction!()).rejects.toMatchObject({
      name: 'TursoSqlError',
      code: 'SQLITE_BUSY',
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'begin', error: { name: 'SQLITE_BUSY' } }),
    )
    await holder.rollback()
    await vi.waitFor(() => expect(server.openStreams()).toBe(0))
  })

  it('abandons a released transaction: rollback and close are sent, its writes are gone', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const tx = await pool.transaction!()
    await tx.query('INSERT INTO t VALUES (1)')
    tx.release()
    await expect(tx.query('SELECT 1')).rejects.toThrow(/no longer active/)
    await vi.waitFor(() => expect(server.openStreams()).toBe(0))
    expect(
      bodies()
        .at(-1)
        ?.requests.map((request) => request.type),
    ).toEqual(['execute', 'close'])
    expect((await pool.query('SELECT * FROM t')).rows).toEqual([])
  })
})

describe('pool.connect', () => {
  it('keeps a manual transaction on one stream and rolls it back on release', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const connection = await pool.connect()
    await connection.query('BEGIN')
    await connection.query('INSERT INTO t VALUES ($1)', [8])
    expect((await connection.query('SELECT id FROM t')).rows).toEqual([{ id: 8 }])
    connection.release()
    connection.release()

    await expect(connection.query('SELECT 1')).rejects.toThrow(/has been released/)
    await vi.waitFor(() => expect(server.openStreams()).toBe(0))
    expect(bodies().at(-1)?.requests).toEqual([
      { type: 'execute', stmt: { sql: 'ROLLBACK', args: [], want_rows: true } },
      { type: 'close' },
    ])
    expect((await pool.query('SELECT * FROM t')).rows).toEqual([])
  })

  it('commits a manual transaction it was told to commit', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const connection = await pool.connect()
    await connection.query('BEGIN')
    await connection.query('INSERT INTO t VALUES (1)')
    await connection.query('COMMIT')
    connection.release()
    await vi.waitFor(() => expect(server.openStreams()).toBe(0))
    expect((await pool.query('SELECT * FROM t')).rows).toEqual([{ id: 1 }])
  })

  it('sends nothing for a connection released unused', async () => {
    const connection = await createPool().connect()
    connection.release()
    await Promise.resolve()
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('pool.end', () => {
  it('closes open streams and refuses further work', async () => {
    const pool = createPool()
    await pool.query('CREATE TABLE t (id INTEGER PRIMARY KEY)')
    const tx = await pool.transaction!()
    await tx.query('INSERT INTO t VALUES (1)')

    await pool.end()
    // end() waits for the rollback-and-close it sent.
    expect(server.openStreams()).toBe(0)
    expect(
      bodies()
        .at(-1)
        ?.requests.map((request) => request.type),
    ).toEqual(['execute', 'close'])
    await pool.end()
    await expect(pool.query('SELECT 1')).rejects.toThrow(/has been ended/)
    await expect(pool.connect()).rejects.toThrow(/has been ended/)
    await expect(pool.transaction!()).rejects.toThrow(/has been ended/)
    await expect(tx.query('SELECT 1')).rejects.toThrow(/Turso stream has ended/)
    expect((await createPool().query('SELECT * FROM t')).rows).toEqual([])
  })
})
