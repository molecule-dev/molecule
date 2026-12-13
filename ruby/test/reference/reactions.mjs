import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-resource-reaction'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
await db.query(
  'CREATE TABLE reactions (id TEXT PRIMARY KEY, resourceType TEXT,resourceId TEXT,userId TEXT,type TEXT,createdAt TEXT DEFAULT CURRENT_TIMESTAMP,updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(resourceType,resourceId,userId,type))',
)
api.registerReactionResourceAccessPolicy('post', ({ resourceId }) => resourceId === 'allowed')
const events = []
async function request(handler, body = {}, query = {}, resourceId = 'allowed', userId = 'viewer') {
  const req = { params: { resourceType: 'post', resourceId }, query, body }
  const res = {
    locals: { session: { userId } },
    code: 200,
    status(n) {
      this.code = n
      return this
    },
    json(data) {
      events.push({
        method: { create: 'POST', del: 'DELETE', list: 'GET' }[handler],
        status: this.code,
        data,
        resourceId,
        userId,
        body,
        query,
      })
    },
    end() {
      this.json(null)
    },
  }
  await api[handler](req, res)
}
const like = { type: 'like' }
await request('create', like, {}, 'allowed', null)
for (const handler of ['create', 'list', 'del']) await request(handler, like, {}, 'denied')
for (const body of [
  {},
  { type: '' },
  { type: 23 },
  { type: 'a'.repeat(51) },
  like,
  like,
  { type: 'star' },
])
  await request('create', body)
await request('list')
await request('list', {}, {}, 'allowed', null)
const counts = await api.getReactionCounts('post', 'allowed')
const mine = await api.getUserReactions('post', 'allowed', 'viewer')
await request('del', {}, like)
await request('list')
await request('del')
await request('list')
console.log(JSON.stringify({ events, counts, mine }))
await pool.end()
