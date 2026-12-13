import * as api from '@molecule/api-resource-comment'
import '@molecule/api-resource-user'
import { setStore } from '@molecule/api-database'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
const ownerId = '11111111-1111-4111-8111-111111111111'
const otherId = '22222222-2222-4222-8222-222222222222'
const tables = {
  users: [
    { id: ownerId, username: 'owner', name: 'Owner Name', bio: 'Owner bio', avatar: null },
    { id: otherId, username: 'other', name: null, bio: null, avatar: null },
  ],
  comments: [],
  comment_numbers: [],
}
const rows = (table, where = []) =>
  tables[table].filter((row) =>
    where.every(({ field, operator, value }) => {
      if (operator === 'is_null') return row[field] === null
      if (operator === 'in') return value.includes(row[field])
      assert.equal(operator, '=')
      return row[field] === value
    }),
  )
let tick = 0
function removeCommentCascade(id) {
  const children = tables.comments.filter((r) => r.parentId === id).map((r) => r.id)
  for (const childId of children) removeCommentCascade(childId)
  tables.comments = tables.comments.filter((r) => r.id !== id)
  tables.comment_numbers = tables.comment_numbers.filter((r) => r.commentId !== id)
}
setStore({
  findById: (table, id) => tables[table].find((row) => row.id === id) ?? null,
  findOne: (table, where) => rows(table, where)[0] ?? null,
  findMany: (table, { where, orderBy = [], limit, offset = 0 }) => {
    const result = rows(table, where)
    for (const { field, direction } of orderBy)
      result.sort((a, b) => (a[field] < b[field] ? -1 : 1) * (direction === 'asc' ? 1 : -1))
    return result.slice(offset, limit === undefined ? undefined : offset + limit)
  },
  count: (table, where) => rows(table, where).length,
  create: (table, item) => {
    const now = new Date(++tick).toISOString()
    const data = { id: randomUUID(), ...item, createdAt: now, updatedAt: now }
    tables[table].push(data)
    return { data, affected: 1 }
  },
  updateById: (table, id, item) => {
    const data = tables[table].find((row) => row.id === id)
    Object.assign(data, item)
    return { data, affected: 1 }
  },
  deleteById: (table, id) => {
    if (table === 'comments') removeCommentCascade(id)
    else tables[table] = tables[table].filter((row) => row.id !== id)
    return { affected: 1 }
  },
})
const resource = { resourceType: 'project', resourceId: 'sample' }
const output = []
const normalize = (value) =>
  JSON.parse(
    JSON.stringify(value, (key, v) =>
      ['createdAt', 'updatedAt', 'id', 'userId', 'editedAt', 'parentId'].includes(key) && v != null
        ? 'present'
        : v,
    ),
  )
async function run(name, params, body, userId = ownerId, query = {}) {
  let code = 200,
    result = null
  const res = {
    locals: { session: userId ? { userId } : undefined },
    status(n) {
      code = n
      return this
    },
    json(v) {
      result = v
    },
    end() {},
  }
  await api[name]({ body, params, query }, res)
  output.push([code, normalize(result)])
  return result
}
await run('create', resource, {}, null)
await run('update', { commentId: 'not-a-uuid' }, { body: 'x' }, null)
await run('del', { commentId: 'not-a-uuid' }, null, null)
await run('read', { commentId: 'not-a-uuid' }, null, ownerId)
for (const body of [
  {},
  { body: '' },
  { body: 1, parentId: 'bad', authorName: '' },
  { body: 'x'.repeat(10001), authorName: 'x'.repeat(121) },
])
  await run('create', resource, body)
const first = await run('create', resource, { body: ' first ', authorName: 'ignored' })
const params = { commentId: first.id }
const reply = await run('create', resource, { body: 'reply', parentId: first.id })
const third = await run('create', resource, { body: 'third' })
await run('list', resource)
await run('list', resource, null, ownerId, { limit: '1abc', offset: '1' })
await run('replies', params, null, ownerId, { limit: '900', offset: '-3' })
await run('commentCount', resource)
await run('read', params)
await run('update', params, { body: ' ' })
await run('update', params, { body: 'edited' }, otherId)
await run('del', params, null, otherId)
await run('update', params, { body: ' edited ' })
api.registerResourceAccessPolicy('unknown', () => true)
await run('list', resource)
await run('commentCount', resource)
await run('replies', params)
await run('read', params)
await run('create', resource, { body: 'denied' })
api.registerResourceAccessPolicy('*', ({ action }) => action === 'moderate')
await run('del', params, null, otherId)
api.clearResourceAccessPolicies()
await run('read', params)
await run('read', { commentId: reply.id })

// Service-level checks: ordering, guest comments, numbering API.
const ascFirst = await api.createNumberedComment('project', 'order', ownerId, { body: 'one' })
const ascSecond = await api.createNumberedComment('project', 'order', ownerId, { body: 'two' })
const asc = (await api.getCommentsByResource('project', 'order', { order: 'asc' })).data.map(
  (c) => c.body,
)
const desc = (await api.getCommentsByResource('project', 'order', { order: 'desc' })).data.map(
  (c) => c.body,
)
let guestError = null
try {
  await api.createComment('project', 'guest', null, { body: 'anon' })
} catch (e) {
  guestError = e.message
}
const guest = await api.createComment('project', 'guest', null, {
  body: 'hello from guest',
  authorName: '  Guest User  ',
})
const guestEdited = await api.updateComment(guest.id, ownerId, { body: 'nope' })
const guestDeletedNoMod = await api.deleteComment(guest.id, otherId)
api.registerResourceAccessPolicy('project', ({ action }) => action === 'moderate')
const guestDeletedByMod = await api.deleteComment(guest.id, otherId)
api.clearResourceAccessPolicies()
const byNumInvalid = await api.getCommentByNumber(0)
const byNumValid = await api.getCommentByNumber(third.number)
const nums = Object.fromEntries(
  [...(await api.commentNumbers([third.id, ascFirst.id, ascSecond.id]))].map(([k, v]) => [
    k === third.id ? 'third' : k === ascFirst.id ? 'ascFirst' : 'ascSecond',
    v,
  ]),
)
const idempotentNum = await api.numberComment(third.id)
console.log(
  JSON.stringify({
    http: output,
    service: {
      asc,
      desc,
      guestError,
      guest: normalize(guest),
      guestEdited,
      guestDeletedNoMod,
      guestDeletedByMod,
      byNumInvalid,
      byNumValid: normalize(byNumValid),
      nums,
      idempotentSame: idempotentNum === third.number,
    },
  }),
)
