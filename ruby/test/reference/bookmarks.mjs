import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-resource-bookmark'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
await db.query(
  'CREATE TABLE bookmarks (id TEXT PRIMARY KEY,resourceType TEXT,resourceId TEXT,userId TEXT,folder TEXT,createdAt TEXT DEFAULT CURRENT_TIMESTAMP,updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(resourceType,resourceId,userId))',
)
const events = []
const params = { resourceType: 'post', resourceId: 'one' }
async function call(handler, body = {}, query = {}, actor = 'owner') {
  const req = { params, query, body }
  const res = {
    locals: { session: { userId: actor } },
    code: 200,
    status(n) {
      this.code = n
      return this
    },
    json(data) {
      events.push({ handler, actor, body, query, status: this.code, data })
    },
    end() {
      this.json(null)
    },
  }
  await api[handler](req, res)
}
for (const handler of ['create', 'list', 'check', 'folders', 'del'])
  await call(handler, {}, {}, null)
for (const body of [
  {},
  { resourceType: 0, resourceId: '', folder: null },
  { ...params, folder: 'é'.repeat(256) },
  { ...params, folder: 'work', userId: 'other' },
  { ...params, folder: 'new' },
])
  await call('create', body)
await call('check')
await call('list', {}, { folder: 'work', limit: '501' })
await call('create', { resourceType: 'tag', resourceId: 'two', folder: 'art' })
await call('create', { resourceType: 'tag', resourceId: 'other' })
await call('folders')
await call('list', {}, { resourceType: 'post', limit: '-1' })
await call('list', {}, { offset: '3' })
for (const handler of ['check', 'folders', 'list', 'del']) await call(handler, {}, {}, 'other')
await call('check')
await call('del')
await call('del')
await call('check')
await call('folders')
console.log(JSON.stringify(events))
await pool.end()
