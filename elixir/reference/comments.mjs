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
import * as C from '@molecule/api-resource-comment'
db.exec(
  "CREATE TABLE comments(id TEXT PRIMARY KEY,userId TEXT,resourceType TEXT,resourceId TEXT,parentId TEXT,body TEXT,authorName TEXT,editedAt TEXT,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))); CREATE TABLE comment_numbers(number INTEGER PRIMARY KEY,commentId TEXT UNIQUE)",
)
const [a, b, id] = process.argv.slice(2)
const cases = []
const item = { resourceType: 'article', resourceId: id }
async function run(user, handler, params, input = {}) {
  const route = C.routes.find((r) => r.handler === handler)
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
  await C[handler]({ body: input, query: input, params }, res)
  cases.push({ user, method: route.method, path, input, result })
  return result.body?.id
}
await run(null, 'create', item, { body: 'x' })
for (const input of [
  {},
  { body: '  ' },
  { body: 'ok', parentId: 'invalid' },
  { body: 'ok', authorName: 42 },
])
  await run(a, 'create', item, input)
const root = await run(a, 'create', item, { body: ' first ', authorName: 'spoof' })
const child = await run(b, 'create', item, { body: 'reply', parentId: root })
const target = { commentId: root }
await run(null, 'list', item)
await run(null, 'commentCount', item)
await run(null, 'read', target)
await run(null, 'replies', target)
await run(b, 'update', target, { body: 'forged' })
await run(b, 'del', target)
await run(null, 'list', item, { limit: '1000', offset: '5' })
await run(a, 'update', target, { body: ' edited ' })
C.registerResourceAccessPolicy(
  'article',
  ({ viewerId, action }) => viewerId === a || (action === 'moderate' && viewerId === b),
)
const restricted = cases.length
await run(null, 'read', target)
await run(b, 'create', item, { body: 'not allowed' })
await run(a, 'read', target)
const numbered = await C.getCommentByNumber(await C.numberComment(root))
const numbers = [...(await C.commentNumbers([root, child]))]
const guest = await C.createNumberedComment('article', id, a, { body: 'third' })
C.unregisterResourceAccessPolicy('article')
const unrestricted = cases.length
await run(b, 'del', { commentId: child })
await run(a, 'del', target)
await run(null, 'read', target)
const anonymous = await C.createComment('article', id, null, {
  body: ' hi ',
  authorName: ' Guest ',
})
console.log(
  JSON.stringify({ cases, restricted, unrestricted, numbers, numbered, guest, anonymous }),
)
