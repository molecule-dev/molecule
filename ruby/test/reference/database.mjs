import * as db from '@molecule/api-database'
const missing = []
for (const fn of [db.getPool, db.getStore, db.getMigrator]) {
  try {
    fn()
  } catch (e) {
    missing.push(e.message)
  }
}
const calls = []
const target = new Proxy(
  {},
  {
    get:
      (_, key) =>
      (...args) => {
        calls.push([key, ...args])
        return key
      },
  },
)
db.setStore(target)
db.setPool(target)
db.setMigrator((path, options) => () => calls.push(['migrate', path, options]))
const where = [{ field: 'status', operator: '=', value: 'active' }]
const data = { status: 'inactive' }
const ops = [
  ['findById', 'users', 1],
  ['findOne', 'users', where],
  ['findMany', 'users', { where, select: ['id'], orderBy: [{ field: 'status' }] }],
  ['count', 'users', where],
  ['create', 'users', data],
  ['updateById', 'users', 1, data],
  ['updateMany', 'users', where, data],
  ['deleteById', 'users', 2],
  ['deleteMany', 'users', where],
  ['query', 'select $1', [2]],
  ['connect'],
  ['end'],
]
const results = []
for (const [op, ...args] of ops) results.push(await db[op](...args))
await db.runMigrations('migrations', { namespace: 'demo' })
const malformed = [
  ['deleteMany'],
  ['findOne', null],
  ['updateMany', {}, data],
  ['count', { where }],
  ['findOne', [1]],
  ['findOne', [{}]],
  ['findOne', [{ field: 'a' }]],
  ...[
    null,
    [],
    { field: 'a' },
    { filters: [] },
    { extra: 1 },
    { where: {} },
    { where: [false] },
    { select: 'x' },
    { select: [null] },
    { orderBy: {} },
    { orderBy: [{}] },
  ].map((o) => ['findMany', o]),
]
const errors = []
for (const [op, ...args] of malformed) {
  try {
    await db[op]('t', ...args)
    throw new Error('accepted invalid input')
  } catch (e) {
    if (!(e instanceof TypeError)) throw e
    errors.push(e.message)
  }
}
const tx = []
for (const mode of ['ok', 'work', 'rollback', 'commit', 'unsupported']) {
  const log = []
  const value = {
    commit() {
      log.push('commit')
      if (mode === 'commit') throw new Error('commit failed')
    },
    rollback() {
      log.push('rollback')
      if (mode === 'rollback') throw new Error('rollback failed')
    },
  }
  db.setPool(
    mode === 'unsupported'
      ? {}
      : {
          transaction() {
            log.push('start')
            return value
          },
        },
  )
  try {
    const result = await db.withTransaction(async () =>
      db.withTransaction(async () => {
        log.push(db.getActiveTransaction() === value)
        if (['work', 'rollback'].includes(mode)) throw new Error('failed')
        return 42
      }),
    )
    log.push(result)
  } catch (e) {
    log.push(e.message, e.errors?.map((error) => error.message) ?? null)
  }
  log.push(!!db.getActiveTransaction())
  tx.push(log)
}
console.log(JSON.stringify({ missing, ops, results, calls, malformed, errors, tx }))
