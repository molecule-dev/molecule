/**
 * Tests the worker-side SQLite host (`serveSqlHost`) on the real
 * `@sqlite.org/sqlite-wasm` Node build over in-process microtask pipes, plus
 * OPFS quota error classification.
 */
import sqlite3InitModule, { type Sqlite3Static } from '@sqlite.org/sqlite-wasm'
import { beforeAll, describe, expect, it } from 'vitest'

import type { LocalDbMigration, SqlValue } from '@molecule/app-local-database'

import type { SqlEngine } from '../engine.js'
import { isOpfsQuotaFailure, openInMemory } from '../engine-sqlite-wasm.js'
import { type HostScope, type Pipe, serveSqlHost } from '../host.js'
import type {
  FromWorker,
  HostInfo,
  InitMessage,
  Op,
  QueryResult,
  Result,
  ToWorker,
} from '../protocol.js'

const sampleMigrations: readonly LocalDbMigration[] = [
  {
    version: 1,
    name: 'create-notes',
    statements: ['CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL)'],
  },
]

let sqlite3: Sqlite3Static
beforeAll(async () => {
  sqlite3 = await sqlite3InitModule()
})

class Page {
  private seq = 0
  private readonly waiting = new Map<
    number,
    { resolve: (result: Result) => void; reject: (error: unknown) => void }
  >()
  readonly seen: FromWorker[] = []
  private readonly waiters: {
    type: FromWorker['t']
    resolve: (message: FromWorker) => void
  }[] = []
  deliver: (message: ToWorker) => void = () => undefined

  receive(message: FromWorker): void {
    this.seen.push(message)
    if (message.t === 'res') {
      const entry = this.waiting.get(message.id)
      this.waiting.delete(message.id)
      if (message.ok) entry?.resolve(message.result)
      else entry?.reject(message.error)
    }
    const index = this.waiters.findIndex((waiter) => waiter.type === message.t)
    if (index >= 0) this.waiters.splice(index, 1)[0]?.resolve(message)
  }

  next(type: FromWorker['t']): Promise<FromWorker> {
    return new Promise((resolve) => this.waiters.push({ type, resolve }))
  }

  send<T extends Result = Result>(op: Op): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = ++this.seq
      this.waiting.set(id, { resolve: resolve as (result: Result) => void, reject })
      this.deliver({ t: 'req', id, ...op })
    })
  }

  async rows(sql: string, tx?: number): Promise<SqlValue[][]> {
    return (await this.send<QueryResult>({ op: 'query', sql, ...(tx === undefined ? {} : { tx }) }))
      .rows
  }
}

function pipeFor(page: Page): Pipe {
  return {
    post: (message) => queueMicrotask(() => page.receive(structuredClone(message))),
    listen: (handler) => {
      page.deliver = (message) => queueMicrotask(() => handler(structuredClone(message)))
    },
    close: () => {
      page.deliver = () => undefined
    },
  }
}

async function startHost(
  migrations: readonly LocalDbMigration[] = sampleMigrations,
  wrapEngine: (engine: SqlEngine) => SqlEngine = (engine) => engine,
) {
  const owner = new Page()
  const followers = new Map<string, Page>()
  const gone = new Map<string, () => void>()
  const scope: HostScope = {
    self: pipeFor(owner),
    channel: (_init, clientId) => pipeFor(followers.get(clientId)!),
    whenGone: (_init, clientId) => new Promise((resolve) => gone.set(clientId, resolve)),
  }
  serveSqlHost(scope, async () => wrapEngine(openInMemory(sqlite3)))
  const init: InitMessage = {
    t: 'init',
    namespace: 'test',
    name: 'user-1',
    owner: 'owner-page',
    backend: 'memory',
    migrations: [...migrations],
    supersede: true,
  }
  const ready = owner.next('init')
  owner.deliver(init)
  const reply = await ready
  const join = async (clientId: string): Promise<Page> => {
    const page = new Page()
    followers.set(clientId, page)
    const attached = page.next('attached')
    owner.deliver({ t: 'attach', client: clientId })
    await attached
    return page
  }
  return { owner, reply, join, leave: (clientId: string) => gone.get(clientId)?.() }
}

describe('database host', () => {
  it('opens, runs migrations, proves a write, and reports FTS5 support', async () => {
    const { reply, owner } = await startHost()
    expect(reply).toMatchObject({ t: 'init', ok: true })
    const info = await owner.send<HostInfo>({ op: 'info' })
    expect(info).toMatchObject({
      name: 'user-1',
      backend: 'memory',
      persistent: false,
      fts5: true,
      schemaVersion: 1,
    })
    expect(info.engine).toMatch(/^sqlite-wasm 3\.\d+\.\d+ \(memory\)$/)
    expect(await owner.rows("SELECT name FROM sqlite_schema WHERE name = 'notes'")).toEqual([
      ['notes'],
    ])
    await owner.send({ op: 'exec', sql: 'CREATE VIRTUAL TABLE temp.ft USING fts5(body)' })
    await owner.send({
      op: 'execMany',
      sql: 'INSERT INTO temp.ft (body) VALUES (?)',
      sets: [['quarterly report attached'], ['lunch on friday']],
    })
    expect(await owner.rows("SELECT body FROM temp.ft WHERE ft MATCH 'report'")).toEqual([
      ['quarterly report attached'],
    ])
  })

  it('applies no built-in schema tables when migrations is empty', async () => {
    const { reply, owner } = await startHost([])
    expect(reply).toMatchObject({ t: 'init', ok: true })
    const info = await owner.send<HostInfo>({ op: 'info' })
    expect(info.schemaVersion).toBe(0)
    expect(await owner.rows("SELECT name FROM sqlite_schema WHERE name = 'meta'")).toEqual([])
  })

  it('surfaces supersededBackends from the engine in HostInfo', async () => {
    const { owner } = await startHost([], (engine) => ({
      ...engine,
      supersededBackends: ['indexeddb'],
    }))
    const info = await owner.send<HostInfo>({ op: 'info' })
    expect(info.supersededBackends).toEqual(['indexeddb'])
  })

  it('reports a failing migration as the reason init failed', async () => {
    const { reply } = await startHost([
      ...sampleMigrations,
      { version: 2, name: 'broken', statements: ['CREATE TABLE'] },
    ])
    expect(reply).toMatchObject({
      t: 'init',
      ok: false,
      error: { code: 'sql', message: expect.stringContaining('Migration 2 "broken" failed') },
    })
  })

  it('runs statements with positional/named params, blobs, and row counts', async () => {
    const { owner } = await startHost([])
    await owner.send({
      op: 'exec',
      sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, data BLOB)',
    })
    expect(
      await owner.send({
        op: 'exec',
        sql: 'INSERT INTO t (name, data) VALUES (?, ?)',
        params: ['a', new Uint8Array([1, 2, 3])],
      }),
    ).toEqual({ changes: 1, lastInsertRowId: 1 })
    expect(
      await owner.send({
        op: 'exec',
        sql: 'INSERT INTO t (name) VALUES ($name)',
        params: { $name: 'b' },
      }),
    ).toEqual({ changes: 1, lastInsertRowId: 2 })
    expect(
      await owner.send({
        op: 'execMany',
        sql: 'INSERT INTO t (name) VALUES (?)',
        sets: [['c'], ['d'], ['e']],
      }),
    ).toMatchObject({ changes: 3 })
    const result = await owner.send<QueryResult>({
      op: 'query',
      sql: 'SELECT id, name, data FROM t WHERE id <= ? ORDER BY id',
      params: [2],
    })
    expect(result.columns).toEqual(['id', 'name', 'data'])
    expect(result.rows).toEqual([
      [1, 'a', new Uint8Array([1, 2, 3])],
      [2, 'b', null],
    ])
  })

  it('answers bad SQL with a typed error and keeps serving', async () => {
    const { owner } = await startHost([])
    await expect(
      owner.send({ op: 'exec', sql: 'INSERT INTO nowhere VALUES (1)' }),
    ).rejects.toMatchObject({ code: 'sql', message: expect.stringContaining('no such table') })
    await owner.send({ op: 'exec', sql: 'CREATE TABLE u (id INTEGER PRIMARY KEY)' })
    await owner.send({ op: 'exec', sql: 'INSERT INTO u VALUES (1)' })
    await expect(owner.send({ op: 'exec', sql: 'INSERT INTO u VALUES (1)' })).rejects.toMatchObject(
      { code: 'sql' },
    )
    expect(await owner.rows('SELECT count(*) FROM u')).toEqual([[1]])
  })

  it('makes execMany all-or-nothing outside a transaction', async () => {
    const { owner } = await startHost([])
    await owner.send({ op: 'exec', sql: 'CREATE TABLE u (id INTEGER PRIMARY KEY)' })
    await expect(
      owner.send({ op: 'execMany', sql: 'INSERT INTO u VALUES (?)', sets: [[1], [2], [1]] }),
    ).rejects.toMatchObject({ code: 'sql' })
    expect(await owner.rows('SELECT count(*) FROM u')).toEqual([[0]])
  })

  it('makes other pages wait for a transaction to end, then shows them its result', async () => {
    const { owner, join } = await startHost([])
    const other = await join('page-2')
    await owner.send({ op: 'exec', sql: 'CREATE TABLE t (n INTEGER)' })
    const { tx } = await owner.send<{ tx: number }>({ op: 'begin' })
    await owner.send({ op: 'exec', sql: 'INSERT INTO t VALUES (1)', tx })
    const order: string[] = []
    const waiting = other.rows('SELECT count(*) FROM t').then((rows) => {
      order.push('other read')
      return rows
    })
    await owner.send({ op: 'exec', sql: 'INSERT INTO t VALUES (2)', tx })
    expect(await owner.rows('SELECT count(*) FROM t', tx)).toEqual([[2]])
    order.push('commit')
    await owner.send({ op: 'commit', tx })
    expect(await waiting).toEqual([[2]])
    expect(order).toEqual(['commit', 'other read'])
  })

  it('rolls back and refuses statements on a finished transaction', async () => {
    const { owner } = await startHost([])
    await owner.send({ op: 'exec', sql: 'CREATE TABLE t (n INTEGER)' })
    const { tx } = await owner.send<{ tx: number }>({ op: 'begin' })
    await owner.send({ op: 'exec', sql: 'INSERT INTO t VALUES (1)', tx })
    await owner.send({ op: 'rollback', tx })
    expect(await owner.rows('SELECT count(*) FROM t')).toEqual([[0]])
    await expect(
      owner.send({ op: 'exec', sql: 'INSERT INTO t VALUES (1)', tx }),
    ).rejects.toMatchObject({ code: 'invalid' })
    await expect(owner.send({ op: 'commit', tx })).rejects.toMatchObject({ code: 'invalid' })
  })

  it("prevents one page from using another page's transaction", async () => {
    const { owner, join } = await startHost([])
    const other = await join('page-2')
    await owner.send({ op: 'exec', sql: 'CREATE TABLE t (n INTEGER)' })
    const { tx } = await owner.send<{ tx: number }>({ op: 'begin' })
    await expect(
      other.send({ op: 'exec', sql: 'INSERT INTO t VALUES (9)', tx }),
    ).rejects.toMatchObject({ code: 'invalid' })
    await owner.send({ op: 'commit', tx })
    expect(await owner.rows('SELECT count(*) FROM t')).toEqual([[0]])
  })

  it('rolls back the transaction of a page that went away and unblocks others', async () => {
    const { owner, join, leave } = await startHost([])
    const other = await join('page-2')
    await owner.send({ op: 'exec', sql: 'CREATE TABLE t (n INTEGER)' })
    const { tx } = await other.send<{ tx: number }>({ op: 'begin' })
    await other.send({ op: 'exec', sql: 'INSERT INTO t VALUES (1)', tx })
    const waiting = owner.rows('SELECT count(*) FROM t')
    leave('page-2')
    expect(await waiting).toEqual([[0]])
    await owner.send({ op: 'exec', sql: 'INSERT INTO t VALUES (2)' })
    expect(await owner.rows('SELECT n FROM t')).toEqual([[2]])
  })

  it('answers destroy before notifying every page, then refuses statements', async () => {
    let destroyed = 0
    const { owner, join } = await startHost(sampleMigrations, (engine) => ({
      ...engine,
      destroy: async () => {
        destroyed += 1
        await engine.destroy()
      },
    }))
    const other = await join('page-2')
    const ownerTold = owner.next('destroyed')
    await other.send({ op: 'destroy' })
    await ownerTold
    expect(destroyed).toBe(1)
    const types = other.seen.map((message) => message.t)
    expect(types.indexOf('res')).toBeLessThan(types.indexOf('destroyed'))
    await expect(owner.send({ op: 'query', sql: 'SELECT 1' })).rejects.toMatchObject({
      code: 'closed',
    })
  })

  it('closes on shutdown even while a transaction is open', async () => {
    const { owner } = await startHost([])
    await owner.send({ op: 'begin' })
    const done = owner.next('shutdown')
    owner.deliver({ t: 'shutdown' })
    await done
    await expect(owner.send({ op: 'query', sql: 'SELECT 1' })).rejects.toMatchObject({
      code: 'closed',
    })
  })
})

describe('isOpfsQuotaFailure', () => {
  it('classifies SQLITE_FULL, SQLITE_IOERR_WRITE, QuotaExceededError, and short-write VFS errors', () => {
    expect(isOpfsQuotaFailure(13, undefined, true)).toBe(true)
    expect(isOpfsQuotaFailure(13, undefined, false)).toBe(true)
    expect(isOpfsQuotaFailure(778, undefined, true)).toBe(true)
    expect(isOpfsQuotaFailure(778, undefined, false)).toBe(false)
    expect(
      isOpfsQuotaFailure(10, new DOMException('Quota exceeded', 'QuotaExceededError'), true),
    ).toBe(true)
    expect(isOpfsQuotaFailure(10, new Error('Unknown write() failure.'), true)).toBe(true)
    expect(isOpfsQuotaFailure(10, new Error('Something unrelated'), true)).toBe(false)
    expect(isOpfsQuotaFailure(1, undefined, true)).toBe(false)
  })
})
