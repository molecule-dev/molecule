import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
const db = new DatabaseSync(':memory:')
setStore(
  createStore({
    async query(sql, values = []) {
      const stmt = db.prepare(sql)
      const params = values.map((v) => (typeof v === 'boolean' ? Number(v) : v))
      if (stmt.columns().length) {
        const rows = stmt.all(...params).map((row) => {
          for (const key of ['isDefaultShipping', 'isDefaultBilling'])
            if (key in row) row[key] = Boolean(row[key])
          return row
        })
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: stmt.run(...params).changes }
    },
  }),
)
import * as A from '@molecule/api-resource-address'
db.exec(
  "CREATE TABLE addresses(id TEXT PRIMARY KEY,userId TEXT,label TEXT,recipientName TEXT,line1 TEXT,line2 TEXT,city TEXT,region TEXT,postalCode TEXT,countryIso TEXT,phone TEXT,isDefaultShipping INTEGER,isDefaultBilling INTEGER,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
)
const [a, b] = process.argv.slice(2)
const cases = []
const item = {
  recipientName: 'Ada',
  line1: '1 North',
  city: 'City',
  postalCode: '100',
  countryIso: 'us',
  isDefaultShipping: true,
  userId: b,
}
async function run(user, handler, input = {}, id) {
  const route = A.routes.find((r) => r.handler === handler)
  const path = route.path.replace(':id', id)
  const result = { status: 200 }
  const res = {
    locals: { session: { userId: user } },
    status(n) {
      result.status = n
      return this
    },
    json(v) {
      result.body = v
    },
    end() {},
  }
  await A[handler]({ body: input, query: {}, params: { id } }, res)
  cases.push({ user, method: route.method, path, input, result })
  return result.body?.id
}
await run(null, 'list')
await run(a, 'create', {})
for (const countryIso of ['USA', 'a', 'a3', null]) await run(a, 'create', { ...item, countryIso })
const one = await run(a, 'create', item)
await run(b, 'read', {}, one)
await run(b, 'del', {}, one)
await run(b, 'update', { city: 'private' }, one)
await run(b, 'setAsDefault', { kind: 'billing' }, one)
await run(a, 'read', {}, one)
const two = await run(a, 'create', {
  ...item,
  line2: 'A',
  region: 'West',
  label: 'Home',
  isDefaultBilling: true,
})
await run(a, 'list')
await run(a, 'update', { countryIso: 'ca', isDefaultShipping: true }, one)
await run(a, 'update', { phone: null }, two)
await run(a, 'setAsDefault', { kind: 'other' }, two)
await run(a, 'setAsDefault', { kind: 'billing' }, one)
await run(a, 'setAsDefault', { kind: 'shipping' }, two)
await run(a, 'list')
await run(a, 'del', {}, one)
await run(a, 'del', {}, one)
await run(a, 'list')
console.log(
  JSON.stringify({
    cases,
    count: await A.countAddresses(a),
    shipping: await A.getDefaultAddress(a, 'shipping'),
    billing: await A.getDefaultAddress(a, 'billing'),
  }),
)
