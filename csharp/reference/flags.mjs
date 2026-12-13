import { DatabaseSync } from 'node:sqlite'
import { setStore } from '@molecule/api-database'
import { createProvider } from '@molecule/api-feature-flags-database'
const { createStore } = await import(
  new URL('./store.js', import.meta.resolve('@molecule/api-database-sqlite'))
)
const db = new DatabaseSync(':memory:')
db.exec(
  'CREATE TABLE flags(id TEXT PRIMARY KEY, name TEXT UNIQUE, enabled INTEGER, description TEXT, rules TEXT, percentage REAL, created_at TEXT, updated_at TEXT)',
)
setStore(
  createStore({
    async query(sql, p = []) {
      const stmt = db.prepare(sql)
      const params = p.map((x) => (typeof x === 'boolean' ? Number(x) : x))
      if (stmt.columns().length) {
        const rows = stmt.all(...params)
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: stmt.run(...params).changes }
    },
  }),
)
const provider = createProvider({ tableName: 'flags' })
const cases = []
let now = 1700000000000
const NativeDate = Date
globalThis.Date = class extends NativeDate {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
}
async function run(op, ...args) {
  now += 1000
  try {
    cases.push({ op, args, now, result: (await provider[op](...args)) ?? null })
  } catch (e) {
    cases.push({ op, args, now, error: e.message })
  }
}
await run('isEnabled', 'missing')
await run('getFlag', 'missing')
await run('deleteFlag', 'missing')
for (const [i, operator] of [
  'eq',
  'neq',
  'in',
  'notIn',
  'gt',
  'lt',
  'invalid',
  'in',
  'notIn',
].entries()) {
  const name = 'filter' + i
  const rules = [{ attribute: 'value', operator, value: i === 2 || i === 3 ? [2, '3', null] : 2 }]
  await run('setFlag', { name, description: 'example', enabled: true, rules })
  await run('getFlag', name)
  await run('isEnabled', name)
  await run('isEnabled', name, {})
  for (const value of [2, 3, '3', 1, '2', null, true, {}])
    await run('isEnabled', name, { attributes: { value } })
}
for (const percentage of [0, 1, 25, 50, 99, 100]) {
  const name = 'flag' + percentage
  await run('setFlag', { name, enabled: true, percentage })
  for (let i = 0; i < 32; i++) await run('isEnabled', name, { userId: '✨猫😃' + i })
  await run('isEnabled', name, { userId: '' })
}
await run('setFlag', {
  name: 'multi',
  rules: [
    { attribute: 'val', operator: 'gt', value: 1 },
    { attribute: 'val', operator: 'lt', value: 4 },
  ],
  enabled: true,
})
for (const val of [0, 2, 4]) await run('isEnabled', 'multi', { attributes: { val } })
await run('getAllFlags')
for (const user of ['one', 'two', '☁️', ''])
  for (const subset of [null, [], ['missing', 'flag50', 'flag99', 'filter1']])
    await run('evaluateForUser', user, subset)
await run('setFlag', { name: 'filter0', enabled: false })
await run('getFlag', 'filter0')
await run('isEnabled', 'filter0')
await run('deleteFlag', 'filter0')
await run('getAllFlags')
console.log(JSON.stringify(cases))
