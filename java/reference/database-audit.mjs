import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite/store.js'
import { setPool, setStore } from '@molecule/api-database'
import { createProvider } from '@molecule/api-audit-database'
const db = new DatabaseSync(process.argv[2])
const pool = {
  async query(sql, args = []) {
    const stmt = db.prepare(sql)
    args = args.map((item) => (item instanceof Date ? item.toISOString() : item))
    if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
    const rows = stmt.all(...args)
    return { rows, rowCount: rows.length }
  },
}
setPool(pool)
setStore(createStore(pool))
const audit = createProvider({ tableName: 'audit_fixture' })
for (let i = 0; i < 60; i++)
  await audit.log({
    actor: 'user' + (i % 4),
    action: i % 2 ? 'add' : 'delete',
    resource: 'é🍒',
    resourceId: i % 3 ? undefined : String(i % 9),
    details: i % 5 ? { qty: i, notes: 'a,"b"\r\n', nested: [true, null] } : undefined,
    userAgent: i % 3 ? 'Browser' : undefined,
    ip: i % 7 ? '127.0.0.1' : undefined,
  })
const all = (await audit.query({ perPage: 100 })).data
const cases = []
for (let i = 0; i < 96; i++) {
  const opts = {
    actor: [undefined, 'user1', 'user2', 'missing', ''][i % 5],
    action: [undefined, 'add', 'delete'][i % 3],
    resource: i % 7 === 0 ? 'é🍒' : undefined,
    resourceId: i % 11 === 0 ? '3' : undefined,
    startDate: i % 4 === 0 ? all[40].timestamp : undefined,
    endDate: i % 7 === 0 ? all[8].timestamp : undefined,
    page: i % 8 ? (i % 3) + 1 : undefined,
    perPage: i % 7 ? (i % 6) + 1 : undefined,
  }
  cases.push({
    opts,
    page: await audit.query(opts),
    csv: String(await audit.export(opts, 'csv')),
    json: String(await audit.export(opts, 'json')),
  })
}
console.log(JSON.stringify({ all, cases }))
db.close()
