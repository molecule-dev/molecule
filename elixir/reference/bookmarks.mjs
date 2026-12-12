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
import * as B from '@molecule/api-resource-bookmark'
db.exec(
  "CREATE TABLE bookmarks(id TEXT PRIMARY KEY,userId TEXT,resourceType TEXT,resourceId TEXT,folder TEXT,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
)
const [a, b] = process.argv.slice(2)
import * as F from '@molecule/api-resource-follow'
db.exec(
  "CREATE TABLE follows(id TEXT PRIMARY KEY,followerId TEXT,targetType TEXT,targetId TEXT,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))",
)
const cases = []
const target = { targetType: 'user', targetId: b }
async function run(B, inputs) {
  for (const [user, handler, input = {}] of inputs) {
    const route = B.routes.find((r) => r.handler === handler)
    const path = route.path.replace(/:(\w+)/g, (_, k) => input[k])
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
    await B[handler]({ body: input, query: input, params: input }, res)
    cases.push({ user, method: route.method, path, input, result })
  }
}
const item = { resourceType: 'post', resourceId: '1', folder: 'saved' }
await run(B, [
  [null, 'list'],
  [a, 'create', {}],
  [a, 'create', { resourceType: '', resourceId: false }],
  [a, 'create', { ...item, folder: '😀'.repeat(256) }],
  [b, 'create', { ...item, resourceId: 'unicode', folder: '😀'.repeat(128) }],
  [b, 'del', { ...item, resourceId: 'unicode' }],
  [a, 'check', item],
  [a, 'create', item],
  [a, 'create', { ...item, folder: 'other' }],
  [a, 'check', item],
  [b, 'check', item],
  [b, 'del', item],
  [a, 'check', item],
  [a, 'list'],
  [a, 'folders'],
  [b, 'list'],
  [a, 'create', { resourceType: 'note', resourceId: '2' }],
  [a, 'create', { ...item, resourceId: '3', folder: 'archive' }],
  [a, 'folders'],
  [a, 'list', { folder: 'saved', limit: '700' }],
  [a, 'list', { resourceType: 'note', limit: '0' }],
  [a, 'list', { limit: '1', offset: '5' }],
  [a, 'del', item],
  [a, 'check', item],
  [a, 'del', item],
])
const bookmarks = cases.splice(0)
await run(F, [
  [null, 'following'],
  [null, 'list', target],
  [a, 'checkFollowing', target],
  [a, 'create', { ...target, followerId: b }],
  [a, 'create', target],
  [a, 'following'],
  [a, 'checkFollowing', target],
  [null, 'list', { ...target, limit: '600' }],
  [b, 'following'],
  [b, 'checkFollowing', target],
  [b, 'del', target],
  [a, 'checkFollowing', target],
  [a, 'del', target],
  [a, 'del', target],
  [a, 'checkFollowing', target],
  [null, 'list', target],
  [a, 'create', target],
  [a, 'following', { limit: '0', offset: '2' }],
])
const counts = [
  await F.getFollowingCount(a),
  await F.getFollowerCount('user', b),
  [...(await F.getFollowedIds(a, 'user', [b, a, b]))],
  await F.isFollowing(null, 'user', b),
  [...(await F.getFollowedIds(null, 'user', [a]))],
]
console.log(JSON.stringify({ bookmarks, follows: cases, counts }))
