import * as bookmark from '@molecule/api-resource-bookmark'
import * as follow from '@molecule/api-resource-follow'
import * as reaction from '@molecule/api-resource-reaction'
let { routes, requestHandlerMap } = bookmark
let tableName = 'bookmarks'
let policy = false,
  fail = false
const service = []
import { setStore } from '@molecule/api-database'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
let records = []
let tick = 0
function rows(table, where) {
  assert.equal(table, tableName)
  if (fail) throw new Error('test store unavailable')
  return records.filter((item) =>
    where.every(({ field, operator, value }) => {
      if (operator === 'in') return value.includes(item[field])
      assert.equal(operator, '=')
      return item[field] === value
    }),
  )
}
setStore({
  findOne: (table, where) => rows(table, where)[0] ?? null,
  count: (table, where) => rows(table, where).length,
  findMany: (table, { where, orderBy, limit, offset = 0 }) => {
    const all = rows(table, where)
    if (orderBy) all.reverse()
    return all.slice(offset, limit === undefined ? undefined : offset + limit)
  },
  create: (table, item) => {
    assert.equal(table, tableName)
    const now = new Date(++tick).toISOString()
    const data = { id: randomUUID(), ...item, createdAt: now, updatedAt: now }
    records.push(data)
    return { data, affected: 1 }
  },
  deleteMany: (table, where) => {
    const removed = rows(table, where)
    records = records.filter((x) => !removed.includes(x))
    return { affected: removed.length }
  },
})
const users = [null, randomUUID(), randomUUID()]
const cases = []
async function run(
  user,
  handler,
  body = {},
  query = {},
  params = { resourceType: 'post', resourceId: 'one' },
) {
  const route = routes.find((r) => r.handler === handler)
  let status = 200,
    response = null
  const res = {
    locals: { session: user ? { userId: users[user] } : null },
    status(code) {
      status = code
      return this
    },
    json(value) {
      response = value
    },
    end() {},
  }
  await requestHandlerMap[handler]({ body, query, params }, res)
  const path = route.path.replace(/:(\w+)/g, (_, key) => params[key])
  cases.push({
    policy,
    fail,
    user,
    method: route.method,
    path: path + (Object.keys(query).length ? '?' + new URLSearchParams(query) : ''),
    body,
    status,
    response,
  })
}
for (const { handler } of routes) await run(0, handler)
for (const body of [
  {},
  { resourceType: 1, resourceId: null, folder: false },
  { resourceType: '', resourceId: '', folder: '' },
  { resourceType: 'a'.repeat(256), resourceId: 'b'.repeat(256), folder: 'c'.repeat(256) },
])
  await run(1, 'create', body)
await run(1, 'check')
for (const [resourceType, resourceId, folder] of [
  ['post', 'one', 'z'],
  ['post', 'one', 'ignored'],
  ['post', 'two', 'a'],
  ['note', 'one', 'a'],
  ['note', 'two'],
])
  await run(1, 'create', { resourceType, resourceId, folder })
await run(1, 'check')
await run(1, 'folders')
for (const query of [
  {},
  { limit: '1', offset: '1' },
  { limit: '600', folder: 'a' },
  { resourceType: 'post', limit: '-1' },
  { limit: '0', offset: 'abc' },
  { limit: '2abc' },
])
  await run(1, 'list', {}, query)
for (const handler of ['check', 'folders', 'list', 'del']) await run(2, handler)
for (const handler of ['check', 'del', 'del', 'check', 'folders', 'list']) await run(1, handler)
records = []
tableName = 'follows'
;({ routes, requestHandlerMap } = follow)
async function target(user, method, id = 'one', query = {}) {
  await run(user, method, {}, query, { targetType: 'post', targetId: id })
}
for (const { handler } of routes) await target(0, handler)
for (const handler of ['checkFollowing', 'create', 'create', 'checkFollowing'])
  await target(1, handler)
await target(1, 'create', 'two')
await target(2, 'create')
await target(0, 'list')
await target(0, 'list', 'one', { offset: '1', limit: '1' })
service.push([
  cases.length,
  [
    await follow.getFollowerCount('post', 'one'),
    await follow.getFollowingCount(users[1]),
    [...(await follow.getFollowedIds(users[1], 'post', ['one', 'one', 'two', 'none']))].sort(),
    await follow.isFollowing(null, 'post', 'one'),
  ],
])
await target(1, 'following')
await target(2, 'following')
await target(2, 'del')
await target(2, 'checkFollowing')
await target(1, 'checkFollowing')
await target(0, 'list')
records = []
tableName = 'reactions'
;({ routes, requestHandlerMap } = reaction)
for (const { handler } of routes) await run(0, handler)
for (const body of [null, [], { type: null }]) await run(1, 'create', body)
for (const type of [undefined, 1, '', 'a'.repeat(51), 'like', 'like', 'heart'])
  await run(1, 'create', { type })
await run(2, 'create', { type: 'like' })
service.push([
  cases.length,
  [
    await reaction.getReactionCounts('post', 'one'),
    (await reaction.getUserReactions('post', 'one', users[1])).map((r) => r.type),
  ],
])
for (const user of [0, 1, 2]) await run(user, 'list')
await run(1, 'del', {}, { type: 'like' })
await run(1, 'list')
await run(1, 'del')
await run(2, 'list')
policy = true
reaction.registerReactionResourceAccessPolicy('post', ({ viewerId }) => viewerId === users[1])
for (const user of [1, 2]) {
  await run(user, 'create', { type: 'like' })
  await run(user, 'list')
  await run(user, 'del')
}
await run(0, 'list')
await run(1, 'list', {}, {}, { resourceType: 'other', resourceId: 'one' })
fail = true
for (const [api, table] of [
  [bookmark, 'bookmarks'],
  [follow, 'follows'],
  [reaction, 'reactions'],
]) {
  tableName = table
  ;({ routes, requestHandlerMap } = api)
  for (const { handler } of routes) {
    if (api === follow) await target(1, handler)
    else await run(1, handler, { resourceType: 'post', resourceId: 'one', type: 'like' })
  }
}
console.log(JSON.stringify({ users, cases, service }))
