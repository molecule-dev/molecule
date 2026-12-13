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
import * as R from '@molecule/api-resource-reaction'
db.exec(
  "CREATE TABLE reactions(id TEXT PRIMARY KEY,userId TEXT,resourceType TEXT,resourceId TEXT,type TEXT,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
)
const [a, b, id] = process.argv.slice(2)
const cases = []
const item = { resourceType: 'article', resourceId: id }
async function run(user, handler, input = {}) {
  const route = R.routes.find((r) => r.handler === handler)
  const path = route.path.replace(/:(\w+)/g, (_, k) => item[k])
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
  await R[handler]({ body: input, query: input, params: item }, res)
  cases.push({ user, method: route.method, path, input, result })
}
const like = { type: 'like' }
await run(null, 'create', like)
for (const input of [{}, { type: '' }, { type: 'x'.repeat(51) }, like, like, { type: 'love' }])
  await run(a, 'create', input)
await run(b, 'create', like)
for (const user of [null, a, b]) await run(user, 'list')
const counts = await R.getReactionCounts('article', id)
const own = await R.getUserReactions('article', id, a)
const restricted = cases.length
R.registerReactionResourceAccessPolicy('article', ({ viewerId }) => viewerId === a)
await run(b, 'create', { type: 'sad' })
await run(b, 'list')
await run(b, 'del', like)
await run(a, 'del', like)
await run(a, 'list')
await run(a, 'del')
await run(a, 'list')
console.log(JSON.stringify({ cases, counts, own, restricted, types: R.DEFAULT_REACTION_TYPES }))
