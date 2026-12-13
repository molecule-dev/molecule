import * as db from '@molecule/api-database'
const rows = []
async function attempt(fn) {
  try {
    rows.push(await fn())
  } catch (e) {
    rows.push([e.message, e.cause?.message ?? '', e.errors?.map((x) => x.message) ?? []])
  }
}
function snapshot() {
  rows.push([db.hasMigrator(), db.hasPool(), db.hasStore(), !!db.getActiveTransaction()])
}
snapshot()
for (const fn of [db.getMigrator, db.getPool, db.getStore]) await attempt(fn)
db.setMigrator((dir, opts) => {
  rows.push([dir, opts])
  return async () => {
    rows.push('migrate')
  }
})
await db.runMigrations('migrations', { namespace: 'demo', legacyDirectories: ['legacy'] })
db.setPool({})
await attempt(() => db.withTransaction(() => 1))
for (const mode of ['pass', 'work', 'rollback', 'commit']) {
  db.setPool({
    transaction: async () => {
      rows.push('start')
      return {
        async commit() {
          snapshot()
          if (mode === 'commit') throw Error('commit')
          rows.push('commit')
        },
        async rollback() {
          snapshot()
          if (mode === 'rollback') throw Error('rollback')
          rows.push('rollback')
        },
      }
    },
  })
  await attempt(() =>
    db.withTransaction(async () => {
      snapshot()
      const tx = db.getActiveTransaction()
      return db.withTransaction(async () => {
        rows.push(tx === db.getActiveTransaction())
        if (['work', 'rollback'].includes(mode)) throw Error('work')
        return 'done'
      })
    }),
  )
  snapshot()
}
console.log(JSON.stringify(rows))
