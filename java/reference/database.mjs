import * as db from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-postgresql'
import { randomUUID } from 'node:crypto'
const table = 'contract_' + randomUUID().replaceAll('-', '')
import { createStore as sqliteStore } from '@molecule/api-database-sqlite/store.js'
import { DatabaseSync } from 'node:sqlite'
function memory() {
  const connection = new DatabaseSync(':memory:')
  return {
    async query(sql, args = []) {
      const stmt = connection.prepare(sql)
      if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
      const rows = stmt.all(...args)
      return { rows, rowCount: rows.length }
    },
    async end() {
      connection.close()
    },
  }
}
import * as mysqlApi from '@molecule/api-database-mysql'
const mysql = process.argv[2] === 'mysql'
const sqlite = process.argv[2] === 'sqlite'
const pool = mysql
  ? mysqlApi.createPool()
  : sqlite
    ? memory()
    : createPool({ connectionString: process.env.DATABASE_URL, ssl: false })
const store = (mysql ? mysqlApi.createStore : sqlite ? sqliteStore : createStore)(pool)
const cases = []
async function check(method, ...args) {
  try {
    cases.push({ method, args, result: await db[method](table, ...args) })
  } catch (error) {
    cases.push({ method, args, error: error.message })
  }
}
db.setPool(pool)
db.setStore(store)
const identifier = mysql ? '`' + table + '`' : '"' + table + '"'
const ddl = mysql
  ? '(id VARCHAR(64) PRIMARY KEY, label TEXT, `rank` INTEGER, note TEXT)'
  : '(id TEXT PRIMARY KEY, label TEXT, rank INTEGER, note TEXT)'
try {
  await db.query(`CREATE TABLE ${identifier} ${ddl}`)
  for (const [rank, label] of ['Alpha', 'alpHa', 'A%_', 'beta', 'mini', 'one', 'two'].entries()) {
    await check('create', { id: 'key' + rank, label, rank, note: rank % 2 ? 'odd' : null })
  }
  const orderBy = [{ field: 'rank', direction: 'desc' }]
  for (const operator of [
    '=',
    '!=',
    '<',
    '>',
    '<=',
    '>=',
    'in',
    'not_in',
    'like',
    'ilike',
    'is_null',
    'is_not_null',
    'wrong',
  ]) {
    const field = operator.includes('like') ? 'label' : operator.startsWith('is_') ? 'note' : 'rank'
    for (const value of operator.includes('in')
      ? [[1, 2], [], 5]
      : field === 'label'
        ? ['%a%', 'a', '%_', 'A%', '_']
        : field === 'rank'
          ? [2, [2]]
          : [null]) {
      const where = [{ field, operator, value }]
      await check('findMany', { where, orderBy, select: ['rank', 'label'], limit: 3, offset: 1 })
      await check('count', where)
    }
  }
  for (const where of [
    [],
    [{ field: 'rank', operator: '=', value: 3 }],
    [{ field: '', operator: '=' }],
    [{ field: 'rank', operator: '' }],
    [null],
    [{ field: 'bad field', operator: '=' }],
  ]) {
    await check('updateMany', where, { note: 'changed' })
    await check('deleteMany', where)
  }
  for (const id of ['key1', 'missing']) {
    await check('findById', id)
    await check('updateById', id, {})
    await check('updateById', id, { label: 'edited' })
    await check('deleteById', id)
  }
  await check('findOne', [{ field: 'rank', operator: '=', value: 4 }])
  await check('findMany', { orderBy })
  await check('findMany', { orderBy, limit: 0 })
  await check('findMany', { select: [''] })
  await check('findMany', { orderBy: [{ field: '', direction: 'desc' }] })
  console.log(JSON.stringify({ ddl, cases }))
} finally {
  await pool.query(`DROP TABLE IF EXISTS ${identifier}`)
  await db.end()
}
