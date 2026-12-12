import * as comments from '@molecule/api-resource-comment'
import { setPool, setStore } from '@molecule/api-database'
import { createPool, createStore } from '@molecule/api-database-sqlite'
const pool = createPool({ path: ':memory:' })
setPool(pool)
setStore(createStore(pool))
await pool.query(
  'CREATE TABLE comments (id TEXT PRIMARY KEY, resourceType TEXT, resourceId TEXT, userId TEXT, authorName TEXT, parentId TEXT REFERENCES comments(id) ON DELETE CASCADE, body TEXT, editedAt TEXT, createdAt TEXT DEFAULT CURRENT_TIMESTAMP, updatedAt TEXT DEFAULT CURRENT_TIMESTAMP)',
)
await pool.query(
  'CREATE TABLE comment_numbers (number INT PRIMARY KEY, commentId TEXT UNIQUE REFERENCES comments(id) ON DELETE CASCADE)',
)
const entries = []
const userId = '11111111-1234-4234-8234-111111111111'
const resource = { resourceType: 'project', resourceId: 'sample' }
async function call(handler, params, body = {}, who = userId, query = {}) {
  let status = 200,
    response = null
  const res = {
    locals: { session: who ? { userId: who } : undefined },
    status(code) {
      status = code
      return this
    },
    json(b) {
      response = b
    },
    end() {},
  }
  await comments.requestHandlerMap[handler]({ params, query, body }, res)
  entries.push({ handler, params, body, who, query, status, response })
  return response
}
try {
  await call('create', resource, { body: 'test' }, null)
  for (const body of [
    {},
    { body: 22 },
    { body: ' ' },
    { body: 'ok', parentId: 'bad' },
    { body: 'ok', authorName: ' ' },
    { body: 'a'.repeat(10001) },
  ])
    await call('create', resource, body)
  const root = await call('create', resource, { body: '  root  ', authorName: 'ignored' })
  const item = { commentId: root.id }
  await call('create', resource, { body: 'nested', parentId: root.id })
  await call('read', item, {}, null)
  await call('commentCount', resource)
  await call('list', resource, {}, null, { limit: '600', offset: '-1' })
  await call('replies', item)
  await call('update', item, { body: 'not mine' }, 'other')
  await call('del', item, {}, 'other')
  await call('update', item, { body: '  changed  ' })
  await call('del', item)
  await call('read', item)
  await call('commentCount', resource)
  console.log(JSON.stringify({ routes: comments.routes, entries }))
} finally {
  await pool.end()
}
