import * as db from '@molecule/api-database'
import * as sqlite from '@molecule/api-database-sqlite'
import * as api from '@molecule/api-resource-comment'

const pool = sqlite.createPool({ path: ':memory:' })
db.setPool(pool)
db.setStore(sqlite.createStore(pool))
for (const sql of [
  'CREATE TABLE comments (id TEXT PRIMARY KEY, resourceType TEXT, resourceId TEXT, userId TEXT, authorName TEXT, parentId TEXT, body TEXT, editedAt TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE comment_numbers (number INTEGER UNIQUE NOT NULL, commentId TEXT UNIQUE NOT NULL)',
]) {
  await db.query(sql)
}

api.registerResourceAccessPolicy('post', ({ resourceId, action, viewerId }) => {
  if (resourceId === 'denied') return false
  if (action === 'moderate') return viewerId === 'moderator'
  return true
})

const events = []
async function call(handler, opts = {}) {
  const {
    params = { resourceType: 'post', resourceId: 'allowed' },
    body = {},
    query = {},
    actor = 'owner',
  } = opts
  const req = { params, body, query, headers: {} }
  const res = {
    locals: actor ? { session: { userId: actor } } : {},
    code: 200,
    status(n) {
      this.code = n
      return this
    },
    json(data) {
      events.push({ handler, actor, params, body, query, status: this.code, data })
    },
    end() {
      this.json(null)
    },
  }
  await api[handler](req, res)
  return events[events.length - 1]
}

await call('create', { body: { body: 'First comment' }, actor: null })
await call('create', { body: { body: '' } })
await call('create', {
  params: { resourceType: 'post', resourceId: 'denied' },
  body: { body: 'Hidden' },
})
const c1 = await call('create', { body: { body: '  First comment  ' } })
await db.query("UPDATE comments SET createdAt = '2026-01-01T00:00:00.000Z' WHERE id = $1", [
  c1.data.id,
])
const c2 = await call('create', { body: { body: 'Second comment' } })
await db.query("UPDATE comments SET createdAt = '2026-01-01T00:00:01.000Z' WHERE id = $1", [
  c2.data.id,
])
const r1 = await call('create', {
  body: { body: 'Reply one', parentId: c1.data.id },
  actor: 'other',
})
await call('list', { actor: null, query: { limit: '10', offset: '0' } })
await call('commentCount', { actor: null })
await call('read', { params: { commentId: c1.data.id }, actor: null })
await call('replies', { params: { commentId: c1.data.id }, actor: null })
await call('update', {
  params: { commentId: c1.data.id },
  body: { body: 'Edited' },
  actor: 'other',
})
await call('update', {
  params: { commentId: c1.data.id },
  body: { body: 'Edited by owner' },
  actor: 'owner',
})
await call('del', { params: { commentId: c2.data.id }, actor: 'other' })
await call('del', { params: { commentId: c2.data.id }, actor: 'moderator' })
await call('del', { params: { commentId: r1.data.id }, actor: 'other' })
await call('commentCount', { actor: null })

const byNum = await api.getCommentByNumber(1)
const nums = Object.fromEntries(await api.commentNumbers([c1.data.id]))
console.log(JSON.stringify({ events, byNum, nums }))
await pool.end()
