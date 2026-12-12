import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore, setPool } from '@molecule/api-database'
const db = new DatabaseSync(':memory:')
const pool = {
  async query(sql, values = []) {
    const stmt = db.prepare(sql.replace('::text', '').replace('LIMIT $1', 'LIMIT ?'))
    if (stmt.columns().length) {
      const rows = stmt.all(...values)
      return { rows, rowCount: rows.length }
    }
    return { rows: [], rowCount: stmt.run(...values).changes }
  },
}
setPool(pool)
setStore(createStore(pool))
import * as R from '@molecule/api-resource-tag'
db.exec(`CREATE TABLE tags(id TEXT PRIMARY KEY,name TEXT,slug TEXT UNIQUE,color TEXT,description TEXT,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updatedAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
CREATE TABLE resource_tags(id TEXT PRIMARY KEY,tagId TEXT REFERENCES tags(id) ON DELETE CASCADE,resourceType TEXT,resourceId TEXT,createdAt TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));`)
const [a, b, id] = process.argv.slice(2)
const cases = []
const item = { resourceType: 'product', resourceId: id }
async function run(user, handler, params, input = {}) {
  const route = R.routes.find((r) => r.handler === handler)
  const path = route.path.replace(/:(\w+)/g, (_, k) => params[k])
  const result = { status: 200 }
  const res = {
    locals: { session: { userId: user, isAdmin: user === a } },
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

R.registerTagOwnershipResolver('product', (ctx) => ctx.userId === a && ctx.resourceId === id)
const data = { name: ' Café ', color: '#123abc', description: 'Original' }
await run(null, 'create', {}, data)
await run(b, 'create', {}, data)
await run(a, 'create', {}, { name: '  ' })
await run(a, 'create', {}, { name: '!!' })
const first = { id: await run(a, 'create', {}, data) }
const second = { id: await run(a, 'create', {}, { name: data.name }) }
await run(b, 'update', first, { name: 'Invalid' })
await run(a, 'update', first, { name: 'Beans', color: null, slug: 'ignored' })
await run(null, 'read', first)
await run(null, 'list', {})
const link = { tagId: first.id }
await run(a, 'addTag', { ...item, resourceType: 'unknown' }, link)
await run(b, 'addTag', item, link)
await run(a, 'addTag', item)
await run(a, 'addTag', item, { tagId: id })
await run(a, 'addTag', item, link)
await run(a, 'addTag', item, link)
await run(null, 'popular', {})
await run(null, 'popular', {}, { limit: '-1' })
await run(null, 'getBySlug', { slug: 'cafe' })
await run(null, 'getBySlug', { slug: 'cafe' }, { resourceType: 'other' })
await run(b, 'removeTag', { ...item, ...link })
await run(a, 'removeTag', { ...item, ...link })
await run(a, 'removeTag', { ...item, ...link })
await run(a, 'addTag', item, link)
await run(b, 'del', first)
await run(a, 'del', first)
await run(a, 'removeTag', { ...item, ...link })
await run(null, 'getBySlug', { slug: 'cafe' })
await run(null, 'read', first)
await run(a, 'del', second)
console.log(JSON.stringify(cases))
