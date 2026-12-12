import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-resource-follow'
const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
await db.query(
  'CREATE TABLE follows (id TEXT PRIMARY KEY,followerId TEXT,targetType TEXT,targetId TEXT,createdAt TEXT DEFAULT CURRENT_TIMESTAMP,updatedAt TEXT DEFAULT CURRENT_TIMESTAMP,UNIQUE(followerId,targetType,targetId))',
)
const rows = []
const events = []
async function request(handler, query = {}, userId = 'viewer') {
  const req = { params: { targetType: 'user', targetId: 'one' }, query }
  const res = {
    locals: { session: { userId } },
    code: 200,
    status(n) {
      this.code = n
      return this
    },
    json(body) {
      events.push([this.code, body])
    },
    end() {
      events.push([this.code, null])
    },
  }
  await api[handler](req, res)
}
await request('create', {}, null)
await request('create')
await request('create')
await request('checkFollowing')
await request('list', { limit: '999' }, null)
await request('following', { limit: '0', offset: '1' })
await request('following', { limit: '-1' })
rows.push(
  await api.getFollowerCount('user', 'one'),
  await api.getFollowingCount('viewer'),
  [...(await api.getFollowedIds('viewer', 'user', ['one', 'one', 'two']))],
  await api.isFollowing(null, 'user', 'one'),
)
await request('del')
await request('checkFollowing')
await request('list', {}, null)
await request('del')
console.log(JSON.stringify({ events, rows }))
await pool.end()
