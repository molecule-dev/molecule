/**
 * The DataStore end to end: CRUD through the Turso pool against a Hrana server
 * backed by a real SQLite engine, including withTransaction() atomicity for the
 * CRUD helpers and the error codes callers branch on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  create,
  type DatabasePool,
  type DataStore,
  findMany,
  setPool,
  setStore,
  updateById,
  withTransaction,
} from '@molecule/api-database'

import { createPool } from '../pool.js'
import { createStore } from '../store.js'
import { createHranaServer, type HranaServer } from './hrana-server.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const savedEnv = { url: process.env.TURSO_DATABASE_URL, token: process.env.TURSO_AUTH_TOKEN }
let server: HranaServer
let pool: DatabasePool
let store: DataStore

beforeEach(async () => {
  vi.resetAllMocks()
  server = createHranaServer()
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(server.handle))
  process.env.TURSO_DATABASE_URL = 'http://127.0.0.1:8080'
  delete process.env.TURSO_AUTH_TOKEN
  pool = createPool()
  store = createStore(pool)
  setPool(pool)
  setStore(store)
  await pool.query(
    'CREATE TABLE todos (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, title TEXT NOT NULL, done BOOLEAN NOT NULL DEFAULT 0, meta JSON, position INTEGER)',
  )
  await pool.query(
    'CREATE TABLE accounts (id TEXT PRIMARY KEY, balance INTEGER NOT NULL CHECK (balance >= 0))',
  )
  await pool.query(
    'CREATE TABLE notes (id TEXT PRIMARY KEY, todo_id TEXT NOT NULL REFERENCES todos(id) ON DELETE CASCADE)',
  )
  await pool.query(
    'CREATE TABLE tags (todo_id TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY (todo_id, tag))',
  )
})

afterEach(async () => {
  await pool.end()
  server.close()
  vi.unstubAllGlobals()
  if (savedEnv.url === undefined) delete process.env.TURSO_DATABASE_URL
  else process.env.TURSO_DATABASE_URL = savedEnv.url
  if (savedEnv.token === undefined) delete process.env.TURSO_AUTH_TOKEN
  else process.env.TURSO_AUTH_TOKEN = savedEnv.token
})

describe('createStore over Turso', () => {
  it('generates a uuid id on a bare create and round-trips booleans and JSON', async () => {
    const created = await store.create<{ id: string; done: boolean; meta: unknown }>('todos', {
      user_id: 'u1',
      title: 'Buy milk',
      done: true,
      meta: { tags: ['home'] },
    })

    expect(created.affected).toBe(1)
    expect(created.data?.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(created.data).toMatchObject({ done: true, meta: { tags: ['home'] } })
    expect(await store.findById('todos', created.data!.id)).toEqual(created.data)
  })

  it('leaves a composite-key table without an id column untouched', async () => {
    const created = await store.create('tags', { todo_id: 't1', tag: 'x' })
    expect(created.data).toEqual({ todo_id: 't1', tag: 'x' })
  })

  it('filters, orders, limits, offsets and counts', async () => {
    for (const [index, title] of ['Alpha task', 'beta TASK', 'gamma'].entries()) {
      await store.create('todos', { id: `t${index}`, user_id: 'u1', title, position: index })
    }
    await store.create('todos', {
      id: 'other',
      user_id: 'u2',
      title: 'Alpha elsewhere',
      position: 9,
    })

    const mine = await store.findMany<{ id: string }>('todos', {
      where: [
        { field: 'user_id', operator: '=', value: 'u1' },
        { field: 'title', operator: 'ilike', value: 'task' },
      ],
      orderBy: [{ field: 'position', direction: 'desc' }],
    })
    expect(mine.map((row) => row.id)).toEqual(['t1', 't0'])

    const page = await store.findMany<{ id: string }>('todos', {
      select: ['id'],
      orderBy: [{ field: 'position', direction: 'asc' }],
      limit: 2,
      offset: 1,
    })
    expect(page).toEqual([{ id: 't1' }, { id: 't2' }])

    expect(
      await store.count('todos', [{ field: 'id', operator: 'in', value: ['t0', 't2', 'nope'] }]),
    ).toBe(2)
    expect(await store.count('todos', [{ field: 'id', operator: 'in', value: [] }])).toBe(0)
    expect(
      await store.findOne('todos', [{ field: 'title', operator: 'like', value: 'gam%' }]),
    ).toMatchObject({
      id: 't2',
    })
  })

  it('updates, deletes and refuses unscoped bulk writes', async () => {
    await store.create('todos', { id: 'a', user_id: 'u1', title: 'A' })
    await store.create('todos', { id: 'b', user_id: 'u1', title: 'B' })

    expect(await store.updateById('todos', 'a', { done: true })).toMatchObject({
      affected: 1,
      data: { id: 'a', done: true },
    })
    expect(await store.updateById('todos', 'a', {})).toMatchObject({
      affected: 1,
      data: { id: 'a' },
    })
    expect(
      await store.updateMany('todos', [{ field: 'user_id', operator: '=', value: 'u1' }], {
        title: 'X',
      }),
    ).toEqual({ data: null, affected: 2 })
    await expect(store.updateMany('todos', [], { title: 'Y' })).rejects.toThrow(
      /at least one WHERE condition/,
    )
    await expect(store.deleteMany('todos', [])).rejects.toThrow(/at least one WHERE condition/)
    expect(await store.deleteById('todos', 'b')).toEqual({ data: null, affected: 1 })
    expect(await store.count('todos')).toBe(1)
  })

  it('refuses unsafe identifiers before sending anything', async () => {
    const sent = server.requests.length
    await expect(store.findById('todos"; DROP TABLE todos; --', 'x')).rejects.toThrow(
      /Invalid SQL identifier/,
    )
    expect(server.requests.length).toBe(sent)
  })

  it('surfaces the extended SQLite codes duplicate and FK checks branch on', async () => {
    await store.create('todos', { id: 'dup', user_id: 'u1', title: 'one' })
    await expect(
      store.create('todos', { id: 'dup', user_id: 'u1', title: 'two' }),
    ).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_UNIQUE',
    })
    await expect(store.create('todos', { id: 'n', user_id: 'u1' })).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_NOTNULL',
    })
    await expect(store.create('notes', { id: 'n1', todo_id: 'missing' })).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_FOREIGNKEY',
    })
    await expect(store.create('accounts', { id: 'acc', balance: -1 })).rejects.toMatchObject({
      code: 'SQLITE_CONSTRAINT_CHECK',
    })
  })

  it('applies ON DELETE CASCADE, because every stream enables foreign keys', async () => {
    await store.create('todos', { id: 'parent', user_id: 'u1', title: 'P' })
    await store.create('notes', { id: 'n1', todo_id: 'parent' })
    await store.deleteById('todos', 'parent')
    expect(await store.count('notes')).toBe(0)
  })

  it('names the table in a column error', async () => {
    await expect(
      store.findMany('todos', { where: [{ field: 'nope', operator: '=', value: 1 }] }),
    ).rejects.toThrow(/no such column: "?nope"?.*\(table "todos"\)/)
  })
})

describe('withTransaction over Turso', () => {
  it('commits every CRUD call inside it together', async () => {
    await withTransaction(async () => {
      await create('accounts', { id: 'from', balance: 100 })
      await create('accounts', { id: 'to', balance: 0 })
      await updateById('accounts', 'from', { balance: 40 })
      await updateById('accounts', 'to', { balance: 60 })
    })
    expect(await findMany('accounts', { orderBy: [{ field: 'id', direction: 'asc' }] })).toEqual([
      { id: 'from', balance: 40 },
      { id: 'to', balance: 60 },
    ])
  })

  it('rolls every CRUD call back when one write fails', async () => {
    await store.create('accounts', { id: 'from', balance: 100 })
    await store.create('accounts', { id: 'to', balance: 0 })

    await expect(
      withTransaction(async () => {
        await updateById('accounts', 'to', { balance: 150 })
        await updateById('accounts', 'from', { balance: -50 })
      }),
    ).rejects.toMatchObject({ code: 'SQLITE_CONSTRAINT_CHECK' })

    expect(await findMany('accounts', { orderBy: [{ field: 'id', direction: 'asc' }] })).toEqual([
      { id: 'from', balance: 100 },
      { id: 'to', balance: 0 },
    ])
    expect(server.openStreams()).toBe(0)
  })
})
