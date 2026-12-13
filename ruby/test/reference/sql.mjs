import * as db from '@molecule/api-database'
import * as pg from '@molecule/api-database-postgresql'
import * as mysql from '@molecule/api-database-mysql'
import * as sqlite from '@molecule/api-database-sqlite'
const [name, table] = process.argv.slice(2)
if (!/^contract[a-f0-9]+$/.test(table)) throw new Error('Bad table')
const factory = { postgresql: pg, mysql, sqlite }[name]
const config = {
  postgresql: { connectionString: process.env.MOLECULE_TEST_POSTGRESQL_URL, ssl: false },
  mysql: { connectionString: process.env.MOLECULE_TEST_MYSQL_URL },
  sqlite: { path: ':memory:' },
}[name]
const pool = factory.createPool(config)
db.setPool(pool)
db.setStore(factory.createStore(pool))
const ddl =
  'CREATE TABLE ' + table + ' (id VARCHAR(40) PRIMARY KEY, title VARCHAR(128), points INTEGER)'
const where = (operator, value) => [{ field: 'points', operator, value }]
const a = { id: 'a', title: 'Ruby_100%', points: 3 }
const b = { id: 'b', title: 'Ruby', points: 4 }
const c = { id: 'c', title: null, points: 5 }
const ops = [
  ['create', a],
  ['create', b],
  ['create', c],
  ['findById', 'a'],
  ['findById', 'none'],
  ['count'],
  ['findOne', where('=', 4)],
  [
    'findMany',
    {
      select: ['id', 'title'],
      orderBy: [{ field: 'points', direction: 'desc' }],
      limit: 1,
      offset: 1,
    },
  ],
  ['updateById', 'a', {}],
  ['updateById', 'b', { title: 'Guide' }],
  ['updateMany', where('>=', 4), { points: 6 }],
  ['findMany', { where: [{ field: 'title', operator: 'ilike', value: '_100%' }] }],
  ['count', [{ field: 'title', operator: 'is_null' }]],
  ['count', where('in', [3, 6])],
  ['count', where('not_in', [])],
  ['count', where('in', [])],
  ['count', where('=', [2])],
  ['count', where('in', 2)],
  ['count', where('wat', 1)],
  ['deleteMany', []],
  ['updateMany', [], { points: 4 }],
  ['deleteById', 'b'],
  ['deleteMany', where('>', 4)],
  ['count'],
]
const results = []
try {
  await db.query(ddl)
  try {
    for (const [op, ...args] of ops) {
      try {
        results.push(await db[op](table, ...args))
      } catch (e) {
        if (!/operator|WHERE condition/.test(e.message)) throw e
        results.push(e.message)
      }
    }
    try {
      await db.withTransaction(async () => {
        await db.create(table, b)
        throw new Error('abort')
      })
    } catch (e) {
      if (e.message !== 'abort') throw e
    }
    const rolled = await db.count(table)
    await db.withTransaction(async () => {
      await db.create(table, b)
    })
    const committed = await db.count(table)
    console.log(JSON.stringify({ ddl, ops, results, rolled, committed }))
  } finally {
    await db.query('DROP TABLE ' + table)
  }
} finally {
  await db.end()
}
