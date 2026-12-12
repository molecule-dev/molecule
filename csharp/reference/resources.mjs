import * as api from '@molecule/api-resource'
import { setStore } from '@molecule/api-database'
import { z } from 'zod'
const now = Date.parse('2026-03-01T10:00:00Z')
globalThis.Date = class extends Date {
  constructor(...a) {
    super(...(a.length ? a : [now]))
  }
  static now() {
    return now
  }
}
const items = new Map()
setStore({
  create: (_, p) => {
    if (items.has(p.id)) throw new Error('conflict')
    items.set(p.id, p)
    return { affected: 1 }
  },
  updateById: (_, id, p) => {
    if (!items.has(id)) return { affected: 0 }
    items.set(id, { ...items.get(id), ...p })
    return { affected: 1 }
  },
  deleteById: (_, id) => ({ affected: Number(items.delete(id)) }),
  findById: (_, id) => items.get(id),
  findMany: (_, o) =>
    [...items.values()]
      .filter(
        (item) =>
          !o.where ||
          o.where.every(({ field, operator, value }) =>
            operator === '<' ? item[field] < value : item[field] > value,
          ),
      )
      .sort(
        (a, b) =>
          (o.orderBy[0].direction === 'asc' ? 1 : -1) *
          a[o.orderBy[0].field].localeCompare(b[o.orderBy[0].field]),
      )
      .slice(0, o.limit),
})
const definition = { name: 'Note', tableName: 'notes', schema: z.object({ title: z.string() }) }
const cases = []
async function run(op, args) {
  const result = await api[op](definition)(args)
  cases.push({ op, args, result })
}
const id = 'one'
await run('read', { id })
await run('read', { id, props: { id, title: 'preloaded' } })
await run('create', { id, props: {} })
await run('create', { id, props: { title: 'first', id: 'override', unknown: true } })
await run('create', { id, props: { title: 'duplicate' } })
await run('read', { id, props: { id: 'wrong' } })
await run('update', { id, props: { title: 'next', extra: 1 } })
await run('update', { id: 'missing', props: { title: 'next' } })
await run('update', { id, props: { title: false } })
await run('read', { id })
for (const limit of [undefined, 0, -1, '', 1, '02', 10000, 10001, 'abc', null, true, false])
  for (const orderBy of [undefined, 'updatedAt', 'createdAt', 'other'])
    for (const orderDirection of [undefined, 'asc', 'desc', 'invalid']) {
      await run('query', { query: { limit, orderBy, orderDirection } })
    }
for (const before of [
  { createdAt: '2035' },
  { updatedAt: '2020' },
  { updatedAt: false, createdAt: 1 },
  null,
  'bad',
  {},
])
  for (const after of [{ createdAt: '2020' }, { updatedAt: '2035' }, {}])
    await run('query', { query: { before, after } })
await run('del', { id })
await run('del', { id })
const helpers = []
for (const value of [
  null,
  true,
  false,
  0,
  1,
  -1,
  50,
  1000,
  '  test ',
  '',
  '3.14',
  '1e3',
  ' -5.3rem',
  '  +02',
  '0x32',
  '9000days',
]) {
  helpers.push([
    value,
    api.queryString(value),
    api.queryOffset(value),
    api.queryLimit(value),
    api.queryLimit(value, 10),
    api.getUserId({ locals: { session: { userId: value } } }),
  ])
}
const responses = []
for (const error of [
  null,
  {},
  { statusCode: 418, errorKey: 'demo', message: 'specific' },
  { statusCode: 409, errorKey: 'test' },
  { statusCode: '400', errorKey: 'unknown' },
]) {
  let status
  const res = {
    status(n) {
      status = n
      return this
    },
    json(body) {
      responses.push({ error, status, body })
    },
  }
  api.respondError(res, error, { status: 500, message: 'fallback', errorKey: 'failed' })
}
const mappings = []
for (const mode of ['none', 'mapped', 'early', 'next']) {
  const handler = api.adaptHandler(
    (req) => (mode === 'next' ? null : { statusCode: 200, body: req.body }),
    {
      mapRequest: (req) =>
        mode === 'early'
          ? { response: { statusCode: 409, body: 'conflict' } }
          : mode === 'mapped'
            ? { body: 'mapped' }
            : {},
      mapResponse: (result, req) => ({ ...result, body: [req.body, result.body] }),
    },
  )
  mappings.push({ mode, result: await handler({ body: 'input' }, {}) })
}
console.log(JSON.stringify({ cases, helpers, responses, mappings }))
