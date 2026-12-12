import * as db from '@molecule/api-database'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
const kind = process.argv[2]
const out = { missing: {}, guards: [], calls: [], tx: [], migration: [] }
for (const fn of ['getPool', 'getStore', 'getMigrator']) {
  try {
    db[fn]()
  } catch (e) {
    out.missing[fn] = e.message
  }
}
const table = 'contract_' + randomUUID().replaceAll('-', '')
for (const method of ['count', 'findOne', 'deleteMany', 'updateMany', 'findMany']) {
  const invalid =
    method === 'findMany'
      ? [
          null,
          [],
          1,
          { filter: {} },
          { field: 'bad' },
          { extra: 1 },
          { where: {} },
          { where: [1] },
          { select: 1 },
          { select: [''] },
          { orderBy: {} },
          { orderBy: [{}] },
        ]
      : [
          null,
          true,
          {},
          { where: [] },
          [null],
          [{}],
          [{ field: 'a' }],
          [{ field: '', operator: '=' }],
        ]
  for (const value of invalid) {
    try {
      await db[method](table, value, {})
    } catch (e) {
      out.guards.push({ method, value, message: e.message })
    }
  }
}
db.setMigrator((path, opts) => async () => {
  out.migration.push([path, opts])
})
await db.runMigrations('migrations', { namespace: 'demo' })
db.setPool({})
try {
  await db.withTransaction(async () => {})
} catch (e) {
  out.unsupported = e.message
}
db.setPool({
  transaction: async () => {
    out.tx.push('begin')
    return {
      commit: async () => out.tx.push('commit'),
      rollback: async () => out.tx.push('rollback'),
    }
  },
})
await db.withTransaction(async () => await db.withTransaction(async () => out.tx.push('nested')))
try {
  await db.withTransaction(async () => {
    throw Error('abort')
  })
} catch (e) {
  out.tx.push(e.message)
}
const provider = await import('@molecule/api-database-' + kind)
const sqlite = new DatabaseSync(':memory:')
const pool =
  kind === 'sqlite'
    ? {
        async query(sql, values = []) {
          const stmt = sqlite.prepare(sql)
          if (stmt.columns().length) {
            const rows = stmt.all(...values)
            return { rows, rowCount: rows.length }
          }
          return { rows: [], rowCount: stmt.run(...values).changes }
        },
        async end() {
          sqlite.close()
        },
      }
    : provider.createPool({
        connectionString: kind === 'mysql' ? process.env.MYSQL_URL : process.env.DATABASE_URL,
        ssl: false,
      })
db.setPool(pool)
db.setStore(provider.createStore(pool))
out.flags = [db.hasPool(), db.hasStore(), db.hasMigrator()]
const ddl = '(id VARCHAR(64) PRIMARY KEY, title VARCHAR(120), score INTEGER, note VARCHAR(32))'
const call = async (method, ...args) => {
  const row = { method, args }
  try {
    row.result = await db[method](table, ...args)
  } catch (e) {
    row.error = e.message
  }
  out.calls.push(row)
}
try {
  await db.query('CREATE TABLE ' + table + ' ' + ddl)
  for (const [id, title, score, note] of [
    ['a', 'Alpha_1', 2, null],
    ['b', 'Beta', 3, 'hello'],
    ['c', 'Alpha21', 7, 'world'],
  ])
    await call('create', { id, title, score, note })
  await call('findById', 'b')
  await call('findById', 'absent')
  const eq = (field, value) => ({ field, operator: '=', value })
  await call('findOne', [eq('id', 'a')])
  for (const [field, operator, value] of [
    ['score', '>', 2],
    ['score', '>=', 3],
    ['score', '<', 3],
    ['score', '<=', 3],
    ['score', '!=', 2],
    ['title', 'like', 'a%'],
    ['title', 'ilike', 'HA_'],
    ['score', 'in', [2, 7]],
    ['score', 'not_in', [2]],
    ['score', 'in', []],
    ['score', 'not_in', []],
    ['note', 'is_null'],
    ['note', 'is_not_null'],
  ]) {
    await call('findMany', {
      where: [{ field, operator, value }],
      orderBy: [{ field: 'score', direction: 'desc' }],
      select: ['title', 'score'],
    })
  }
  await call('findMany', { limit: 1, offset: 1, orderBy: [{ field: 'id', direction: 'asc' }] })
  await call('count', [eq('score', 2)])
  await call('updateById', 'a', {})
  await call('updateById', 'b', { score: 9 })
  await call('updateMany', [{ field: 'score', operator: '>', value: 3 }], { note: 'updated' })
  await call('deleteById', 'a')
  await call('deleteMany', [eq('note', 'updated')])
  await call('count', [])
  await call('updateMany', [], { score: 3 })
  await call('deleteMany', [])
  for (const condition of [
    eq('id', [1]),
    { field: 'score', operator: 'in', value: 1 },
    { field: 'id', operator: 'unknown' },
    eq('a.b', 'x'),
  ])
    await call('findMany', { where: [condition] })
  out.ddl = ddl
} finally {
  await db.query('DROP TABLE IF EXISTS ' + table)
  await db.end()
}
console.log(JSON.stringify(out))
