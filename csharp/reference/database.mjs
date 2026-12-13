import * as db from '@molecule/api-database'
const missing = [],
  calls = [],
  guards = [],
  transactions = []
for (const key of ['Pool', 'Store', 'Migrator']) {
  missing.push(db['has' + key]())
  try {
    db['get' + key]()
  } catch (e) {
    missing.push(e.message)
  }
}
const row = { id: 4, name: 'map' },
  mutation = { data: row, affected: 1 }
const store = {}
for (const [op, value] of Object.entries({
  findById: row,
  findOne: row,
  findMany: [row],
  count: 1,
  create: mutation,
  updateById: mutation,
  updateMany: mutation,
  deleteById: mutation,
  deleteMany: mutation,
})) {
  store[op] = async (...args) => {
    calls.push([op, ...args])
    return value
  }
}
db.setStore(store)
const condition = { field: 'id', operator: '=', value: 4 }
const inputs = [
  undefined,
  null,
  false,
  42,
  '',
  {},
  [],
  [condition],
  condition,
  { where: [condition] },
  { field: '', filter: 1 },
  { conditions: [] },
  { filters: 1 },
  { filter: 1 },
  { limit: 4, invalid: true, x: 1 },
  { orderBy: [{ field: 'k', direction: 'asc' }], limit: 1, offset: 2, select: ['name'] },
]
for (const bad of [
  null,
  1,
  false,
  '',
  {},
  [],
  { field: 1 },
  { field: 'id' },
  { field: 'id', operator: 2 },
  { field: 'id', operator: '' },
  condition,
]) {
  inputs.push(
    [condition, bad],
    { where: bad },
    { where: [condition, bad] },
    { orderBy: bad },
    { orderBy: [condition, bad] },
    { select: bad },
    { select: ['k', bad] },
  )
}
for (const op of ['findOne', 'count', 'findMany', 'deleteMany', 'updateMany']) {
  for (const arg of inputs) {
    const before = calls.length
    const test = { op, arg }
    try {
      test.result = await db[op]('things', arg, row)
    } catch (e) {
      test.error = e.message
    }
    test.called = calls.length - before
    guards.push(test)
  }
}
calls.length = 0
const pool = {
  query: async (...a) => {
    calls.push(['query', ...a])
    return { rows: [row], rowCount: 1 }
  },
  connect: async () => {
    calls.push(['connect'])
    return {
      release() {
        calls.push(['release'])
      },
    }
  },
  end: async () => {
    calls.push(['end'])
  },
}
db.setPool(pool)
db.setMigrator((...a) => async () => {
  calls.push(['migrate', ...a])
})
const results = [
  db.hasStore(),
  db.hasPool(),
  db.hasMigrator(),
  db.getStore() === store,
  db.getPool() === pool,
]
results.push(await db.query('SELECT $1', [4]))
;(await db.connect()).release()
await db.runMigrations('abc', { namespace: 'demo', legacyDirectories: ['legacy'] })
for (const [method, ...args] of [
  ['findById', 4],
  ['findOne', [condition]],
  ['findMany', { where: [condition] }],
  ['count'],
  ['create', row],
  ['updateById', 4, row],
  ['updateMany', [condition], row],
  ['deleteById', 4],
  ['deleteMany', []],
])
  results.push(await db[method]('things', ...args))
await db.end()
for (const mode of ['unsupported', 'success', 'fail', 'rollback', 'commit', 'begin']) {
  const trace = []
  if (mode !== 'unsupported')
    pool.transaction = async () => {
      trace.push('begin')
      if (mode === 'begin') throw Error('begin')
      return {
        async commit() {
          trace.push('commit')
          if (mode === 'commit') throw Error('commit')
        },
        async rollback() {
          trace.push('rollback')
          if (mode === 'rollback') throw Error('rollback')
        },
      }
    }
  try {
    trace.push(
      await db.withTransaction(async () => {
        const tx = db.getActiveTransaction()
        trace.push(!!tx)
        return db.withTransaction(async () => {
          await Promise.resolve()
          trace.push(!!tx && db.getActiveTransaction() === tx)
          if (['fail', 'rollback'].includes(mode)) throw Error('work')
          return 7
        })
      }),
    )
  } catch (e) {
    trace.push(e.errors?.map((x) => x.message) ?? e.message)
  }
  trace.push(!!db.getActiveTransaction())
  transactions.push({ mode, trace })
}
console.log(JSON.stringify({ missing, guards, calls, results, transactions }))
