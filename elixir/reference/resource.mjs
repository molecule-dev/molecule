import { DatabaseSync } from 'node:sqlite'
import { createStore } from '@molecule/api-database-sqlite'
import { setStore } from '@molecule/api-database'
import * as R from '@molecule/api-resource'
import { z } from 'zod'
const db = new DatabaseSync(':memory:')
db.exec('CREATE TABLE notes (id TEXT PRIMARY KEY,title TEXT, createdAt TEXT,updatedAt TEXT)')
setStore(
  createStore({
    async query(sql, values = []) {
      const stmt = db.prepare(sql)
      if (stmt.columns().length) {
        const rows = stmt.all(...values)
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: stmt.run(...values).changes }
    },
  }),
)
const resource = { name: 'Note', tableName: 'notes', schema: z.object({ title: z.string() }) }
const cases = []
const id = 'item'
for (const [method, input] of [
  ['read', { id }],
  ['create', { id, props: {} }],
  ['create', { id, props: { title: 3 } }],
  ['create', { id, props: { title: 'a', other: 1, id: 'invalid' } }],
  ['read', { id }],
  ['read', { id, props: { id, title: 'cache' } }],
  ['read', { id, props: { id: 'other', title: 'cache' } }],
  ['update', { id, props: { title: 'b', updatedAt: 'spoof' } }],
  ['update', { id, props: {} }],
  ['update', { id: 'missing', props: { title: 'x' } }],
  ...[
    {},
    { limit: '1', orderBy: 'createdAt', orderDirection: 'asc' },
    { before: { updatedAt: '2000' } },
    { after: { createdAt: '2000' } },
    { limit: 0 },
    { limit: '10001' },
    { limit: 'x' },
    { orderBy: 'id', orderDirection: 'ASC' },
    { after: { createdAt: 42 } },
    { before: null },
  ].map((query) => ['query', { query }]),
  ['del', { id }],
  ['del', { id }],
])
  cases.push([method, input, await R[method](resource)(input)])
const helpers = [null, '', false, ' x ', '123abc', ' -42', '003', 0, 200, 2.4, ['8'], {}].map(
  (v) => [
    v,
    R.getUserId({ locals: { session: { userId: v } } }),
    R.getParamId({ params: { id: v } }),
    R.queryString(v),
    R.queryLimit(v),
    R.queryLimit(v, 7),
    R.queryOffset(v),
  ],
)
import { bond } from '@molecule/api-bond'
const routes = {}
for (const name of [
  'auth',
  'require',
  'forbidden',
  'missing',
  'invalid',
  'fallback',
  'tagged',
  'map',
  'early',
  'pass',
  'error',
  'accepted',
  'limited',
]) {
  const out = (routes[name] = { headers: {} })
  const res = {
    locals: {},
    set(headers) {
      for (const [k, v] of Object.entries(headers)) this.setHeader(k, v)
    },
    setHeader(k, v) {
      out.headers[k.toLowerCase()] = v
    },
    status(s) {
      out.status = s
      return this
    },
    json(b) {
      out.body = b
    },
    send(b) {
      out.body = b
    },
  }
  const next = (e) => {
    if (e) out.error = e
  }
  const fallback = { status: 500, errorKey: 'failure', message: 'Save failed.' }
  const req = { body: { name: 'original' }, ip: '127.0.0.1' }
  switch (name) {
    case 'auth':
      R.authenticateResourceRoute(req, res, next)
      break
    case 'require':
      R.requireUser(res)
      break
    case 'forbidden':
      R.sendForbidden(res)
      break
    case 'missing':
      R.sendNotFound(res)
      break
    case 'invalid':
      R.sendValidationError(res, 'invalid', [
        { path: ['a', 0], message: 'required' },
        { path: ['b'], message: 'wrong' },
      ])
      break
    case 'fallback':
      R.respondError(res, new Error('private'), fallback)
      break
    case 'tagged':
      R.respondError(res, { statusCode: 409, message: 'Conflict', errorKey: 'conflict' }, fallback)
      break
    case 'accepted':
    case 'limited':
      bond('rate-limit', {
        async consume(key) {
          out.key = key
          return { allowed: name === 'accepted', total: 3, remaining: 0, resetAt: new Date(1001) }
        },
      })
      await R.rateLimitResourceRoute('notes', () => (name === 'accepted' ? 'alice' : null))(
        req,
        res,
        next,
      )
      break
    default:
      await R.createRequestHandler(
        (request) => {
          if (name === 'error') throw Error('internal')
          if (name === 'pass') return null
          return { statusCode: 201, body: { name: request.body.name } }
        },
        {
          mapRequest: () =>
            name === 'early'
              ? { response: { statusCode: 403, body: { error: 'early' } } }
              : { body: { name: 'mapped' } },
          mapResponse: (r, request) => ({ ...r, headers: { 'X-Name': request.body.name } }),
        },
      )(req, res, next)
  }
}
const S = R.schema
const stamp = '2024-02-29T04:05:06.007Z'
const props = {
  id: 'e1c966cb-8a5e-43ea-9fa3-e84db10074b9',
  createdAt: stamp,
  updatedAt: stamp,
  unknown: true,
}
const schemas = []
for (const [kind, s, values] of [
  [
    'base',
    S.basePropsSchema,
    [props, {}, null, { ...props, id: 'bad' }, { ...props, createdAt: '2026-02-29T00:00:00Z' }],
  ],
  ['partial', S.partial(S.basePropsSchema), [{}, props, { id: props.id }]],
  ['pick', S.pick(S.basePropsSchema, ['createdAt']), [{}, props]],
  [
    'resource',
    S.resourceSchema(S.basePropsSchema),
    [{ name: 'Note', tableName: 'notes', schema: {} }, {}],
  ],
  [
    'response',
    S.responseSchema(S.basePropsSchema),
    [
      { statusCode: 200, body: { props } },
      { statusCode: 200, body: [props] },
      { statusCode: 403, body: { error: 'Forbidden', extra: 1 } },
      { statusCode: 204, body: 0 },
    ],
  ],
]) {
  for (const v of values) {
    const parsed = S.safeParse(s, v)
    try {
      schemas.push([kind, v, parsed.success, S.validate(s, v)])
    } catch (e) {
      schemas.push([kind, v, parsed.success, e.message])
    }
  }
}
console.log(JSON.stringify({ cases, helpers, routes, schemas }))
