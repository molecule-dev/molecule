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
        const rows = stmt.all(...params)
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: stmt.run(...params).changes }
    },
  }),
)
import * as R from '@molecule/api-resource-review'
db.exec(
  "CREATE TABLE reviews(id TEXT PRIMARY KEY,userId TEXT,resourceType TEXT,resourceId TEXT,rating INTEGER,title TEXT,body TEXT,helpful INTEGER,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));CREATE TABLE review_helpful(id TEXT PRIMARY KEY,reviewId TEXT,userId TEXT)",
)
const [a, b, id] = process.argv.slice(2)
const cases = []
const item = { resourceType: 'product', resourceId: id }
async function run(user, handler, params, input = {}) {
  const route = R.routes.find((r) => r.handler === handler)
  const path = route.path.replace(/:(\w+)/g, (_, k) => params[k])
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
  await R[handler]({ body: input, query: input, params }, res)
  cases.push({ user, method: route.method, path, input, result })
  return result.body?.id
}
const data = { rating: 4, title: 'Title', body: 'Body' }
await run(null, 'create', item, data)
await run(null, 'averageRating', item)
for (const input of [
  {},
  { rating: 6, title: '', body: false },
  { ...data, rating: 1.5 },
  { ...data, rating: '3' },
])
  await run(a, 'create', item, input)
const first = { reviewId: await run(a, 'create', item, { ...data, userId: b, helpful: 88 }) }
const second = { reviewId: await run(b, 'create', item, { ...data, rating: 1 }) }
await run(null, 'averageRating', item)
await run(b, 'update', first, { rating: 3 })
await run(b, 'del', first)
await run(a, 'update', first, { rating: 5, userId: b })
await run(b, 'helpful', first)
await run(b, 'helpful', first)
await run(null, 'read', first)
await run(null, 'list', item, { sortBy: 'helpful', limit: '501' })
await run(null, 'list', item, { sortBy: 'rating', sortDirection: 'asc', limit: '1' })
await run(null, 'averageRating', item)
await run(a, 'del', first)
await run(null, 'read', first)
await run(b, 'del', second)
console.log(JSON.stringify(cases))
