import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pubUrl = pathToFileURL('/repo/php/tests/published/package.json').href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.includes('/packages/api/infrastructure/resource/src/')) {
      if (specifier.startsWith('./') || specifier.startsWith('../')) {
        if (specifier.endsWith('.js')) {
          const tsUrl = new URL(specifier.slice(0, -3) + '.ts', context.parentURL)
          if (existsSync(fileURLToPath(tsUrl))) return { url: tsUrl.href, shortCircuit: true }
        }
      } else if (!specifier.startsWith('node:') && !specifier.startsWith('file:')) {
        return nextResolve(specifier, { ...context, parentURL: pubUrl })
      }
    }
    return nextResolve(specifier, context)
  },
})

const { bond, reset, unbond } = await import('@molecule/api-bond')
const { z } = await import('zod')
const resource = await import('/repo/packages/api/infrastructure/resource/src/index.ts')

const catchMsg = (fn) => {
  try {
    fn()
    return null
  } catch (e) {
    return e.message
  }
}

const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
bond('logger', silentLogger)

const out = {}

// 1. Schema helpers
const noteSchema = resource.schema.basePropsSchema.extend({
  title: z.string().min(1),
})
const partialNote = resource.schema.partial(noteSchema)
const pickedNote = resource.schema.pick(noteSchema, ['title'])
out.schema = {
  baseValid: resource.schema.safeParse(resource.schema.basePropsSchema, {
    id: '550e8400-e29b-41d4-a716-446655440000',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }).success,
  baseBadUuid: resource.schema.safeParse(resource.schema.basePropsSchema, {
    id: 'not-a-uuid',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }).success,
  partialEmpty: resource.schema.safeParse(partialNote, {}).success,
  pickedOk: resource.schema.validate(pickedNote, { title: 'Hello' }),
  pickedBad: catchMsg(() => resource.schema.validate(pickedNote, { title: '' })) !== null,
  idParamOk: resource.schema.safeParse(resource.idParamSchema, { id: 'abc' }).success,
  idParamEmpty: resource.schema.safeParse(resource.idParamSchema, { id: '' }).success,
  responseOk: resource.schema.safeParse(resource.schema.responseSchema(pickedNote), {
    statusCode: 200,
    body: { props: { title: 'Hi' } },
  }).success,
  responseListOk: resource.schema.safeParse(resource.schema.responseSchema(pickedNote), {
    statusCode: 200,
    body: [{ title: 'A' }, { title: 'B' }],
  }).success,
  resourceDescOk: resource.schema.safeParse(resource.schema.resourceSchema(pickedNote), {
    name: 'Note',
    tableName: 'notes',
    schema: pickedNote,
  }).success,
  queryDefaults: resource.querySchema.parse({}),
  queryParsed: resource.querySchema.parse({
    limit: '25',
    orderBy: 'createdAt',
    orderDirection: 'asc',
    before: { updatedAt: '2026-05-01T00:00:00.000Z' },
  }),
}

// 2. CRUD factories
const rows = new Map()
const storeCalls = []
let failNext = null
bond('datastore', {
  async create(table, data) {
    storeCalls.push(['create', table, Object.keys(data).sort()])
    if (failNext) {
      const e = failNext
      failNext = null
      if (e === 'affected0') return { data: null, affected: 0 }
      throw e
    }
    rows.set(data.id, data)
    return { data, affected: 1 }
  },
  async findById(table, id) {
    storeCalls.push(['findById', table, id])
    if (failNext) {
      const e = failNext
      failNext = null
      throw e
    }
    return rows.get(id) ?? null
  },
  async updateById(table, id, data) {
    storeCalls.push(['updateById', table, id, Object.keys(data).sort()])
    if (failNext) {
      const e = failNext
      failNext = null
      if (e === 'affected0') return { data: null, affected: 0 }
      throw e
    }
    if (!rows.has(id)) return { data: null, affected: 0 }
    const merged = { ...rows.get(id), ...data }
    rows.set(id, merged)
    return { data: merged, affected: 1 }
  },
  async deleteById(table, id) {
    storeCalls.push(['deleteById', table, id])
    if (failNext) {
      const e = failNext
      failNext = null
      throw e
    }
    const existed = rows.delete(id)
    return { data: null, affected: existed ? 1 : 0 }
  },
  async findMany(table, opts) {
    storeCalls.push(['findMany', table, opts])
    if (failNext) {
      const e = failNext
      failNext = null
      throw e
    }
    return [...rows.values()]
  },
})

const noteDesc = { name: 'Note', tableName: 'notes', schema: z.object({ title: z.string().min(1) }) }
const createNote = resource.create(noteDesc)
const readNote = resource.read(noteDesc)
const updateNote = resource.update(noteDesc)
const delNote = resource.del(noteDesc)
const queryNote = resource.query(noteDesc)

const fixedId = '550e8400-e29b-41d4-a716-446655440000'
const created = await createNote({
  id: fixedId,
  props: { title: 'First', createdAt: '2020-01-01T00:00:00.000Z' },
})
const createInvalid = await createNote({ props: { title: '' } })
failNext = Object.assign(new Error('dup'), { statusCode: 409 })
const createConflict = await createNote({ props: { title: 'Dup' } })

const readHit = await readNote({ id: fixedId })
const readPassthrough = await readNote({ id: fixedId, props: { id: fixedId, title: 'Cached', createdAt: 'c', updatedAt: 'u' } })
const readMiss = await readNote({ id: 'missing-id' })

const updated = await updateNote({ id: fixedId, props: { title: 'Edited' } })
failNext = Object.assign(new Error('lock'), { statusCode: 409 })
const updateConflict = await updateNote({ id: fixedId, props: { title: 'Edited2' } })

const queried = await queryNote({
  query: {
    limit: '10',
    orderBy: 'createdAt',
    orderDirection: 'asc',
    before: { updatedAt: '2030-01-01T00:00:00.000Z' },
    after: { createdAt: '2020-01-01T00:00:00.000Z' },
  },
})
const queryInvalid = await queryNote({ query: { limit: '0' } })

const deleted = await delNote({ id: fixedId })
const deleteMiss = await delNote({ id: fixedId })
failNext = Object.assign(new Error('denied'), { statusCode: 403 })
const deleteErr = await delNote({ id: fixedId })

out.crud = {
  createStatus: created.statusCode,
  createId: created.body.props.id,
  createTitle: created.body.props.title,
  createServerOverrodeTs: created.body.props.createdAt !== '2020-01-01T00:00:00.000Z',
  createInvalidStatus: createInvalid.statusCode,
  createInvalidKey: createInvalid.body.errorKey,
  createConflict,
  readHitStatus: readHit.statusCode,
  readHitTitle: readHit.body.props.title,
  readPassthrough,
  readMiss,
  updateStatus: updated.statusCode,
  updateTitle: updated.body.props.title,
  updateConflict,
  queryStatus: queried.statusCode,
  queryCount: queried.body.length,
  queryInvalidStatus: queryInvalid.statusCode,
  queryInvalidKey: queryInvalid.body.errorKey,
  deleted,
  deleteMiss,
  deleteErr,
  storeCalls,
}

// 3. Wire adapters & createRequestHandler
const makeRes = (locals = {}) => {
  const rec = { status: null, headers: {}, body: null, nextArgs: [] }
  const res = {
    locals,
    set(h) {
      Object.assign(rec.headers, h)
    },
    setHeader(k, v) {
      rec.headers[k] = v
    },
    status(c) {
      rec.status = c
      return this
    },
    send(b) {
      rec.body = b
    },
    json(b) {
      rec.body = b
    },
  }
  const next = (...args) => rec.nextArgs.push(args)
  return { res, next, rec }
}

const r1 = makeRes({ session: { userId: 'u1' } })
const req1 = { body: { account: { email: 'a@b.test' } }, params: {}, query: {}, headers: {} }
await resource.createRequestHandler(
  (request) => ({ statusCode: 201, headers: { Location: '/u1' }, body: { email: request.body.email } }),
  {
    mapRequest: async (r) => ({ body: r.body.account }),
    mapResponse: async (resp, request) => ({ ...resp, body: { wrapped: resp.body, fromAdapted: request.body.email } }),
  },
)(req1, r1.res, r1.next)

const r2 = makeRes()
let handlerCalled = false
await resource.createRequestHandler(
  () => {
    handlerCalled = true
    return { statusCode: 201, body: 'nope' }
  },
  {
    mapRequest: () => ({ response: { statusCode: 422, headers: { 'X-Early': '1' }, body: { reason: 'early' } } }),
    mapResponse: (resp) => ({ ...resp, body: { mapped: resp.body } }),
  },
)({ body: {}, params: {}, query: {}, headers: {} }, r2.res, r2.next)

const r3 = makeRes()
await resource.createRequestHandler(() => null)({ body: {}, params: {}, query: {}, headers: {} }, r3.res, r3.next)

const r4 = makeRes()
await resource.createRequestHandler(() => {
  throw new Error('explode')
})({ body: {}, params: {}, query: {}, headers: {} }, r4.res, r4.next)

out.adapters = {
  adapted: r1.rec,
  origUnmutated: req1.body.account.email === 'a@b.test',
  early: r2.rec,
  earlySkippedHandler: !handlerCalled,
  fallthrough: r3.rec,
  caught: r4.rec,
}

// 4. respondError + route helpers
const re1 = makeRes()
resource.respondError(
  re1.res,
  Object.assign(new Error('Stripe missing'), { statusCode: 503, errorKey: 'config.notConfigured' }),
  { status: 500, message: 'Fallback', errorKey: 'err.internal' },
)
const re2 = makeRes()
resource.respondError(re2.res, Object.assign(new Error('AWS 403'), { statusCode: 403 }), {
  status: 500,
  message: 'Fallback',
  errorKey: 'err.internal',
})

const rhUnauth = makeRes()
const reqUserNone = resource.requireUser(rhUnauth.res)
const rhAuthMw = makeRes()
await resource.authenticateResourceRoute({}, rhAuthMw.res, rhAuthMw.next)
const rhVal = makeRes()
resource.sendValidationError(rhVal.res, 'item.error.validationFailed', [
  { path: ['a', 'b'], message: 'bad' },
])
const rhNotFound = makeRes()
resource.sendNotFound(rhNotFound.res)
const rhForbidden = makeRes()
resource.sendForbidden(rhForbidden.res)
const rhServer = makeRes()
resource.sendServerError(rhServer.res, 'item.error.failed', 'Failed.', new Error('db'))

out.helpers = {
  taggedErr: re1.rec,
  untaggedErr: re2.rec,
  getUserIdPresent: resource.getUserId({ locals: { session: { userId: 'u9' } } }),
  getUserIdAbsent: resource.getUserId({ locals: {} }),
  requireUserNone: reqUserNone,
  requireUserResp: rhUnauth.rec,
  authMwResp: rhAuthMw.rec,
  paramStr: resource.getParamId({ params: { id: 'p1' } }),
  paramArr: resource.getParamId({ params: { id: ['p2', 'p3'] } }),
  queryString: [resource.queryString('  hi  '), resource.queryString('   '), resource.queryString(42)].map((v) => v ?? null),
  queryLimit: [resource.queryLimit('50'), resource.queryLimit('999'), resource.queryLimit('0'), resource.queryLimit('abc')].map((v) => v ?? null),
  queryOffset: [resource.queryOffset('10'), resource.queryOffset('-5'), resource.queryOffset('abc')].map((v) => v ?? null),
  validationResp: rhVal.rec,
  notFoundResp: rhNotFound.rec,
  forbiddenResp: rhForbidden.rec,
  serverErrResp: rhServer.rec,
}

// 5. rateLimitResourceRoute
unbond('rate-limit')
const rlNoProv = makeRes()
const rlMw = resource.rateLimitResourceRoute('items:create', (res) => resource.getUserId(res), {
  windowMs: 60000,
  max: 1,
  cost: 1,
})
await rlMw({ ip: '1.2.3.4' }, rlNoProv.res, rlNoProv.next)

const consumeCalls = []
let remaining = 1
bond('rate-limit', {
  async consume(key, cost, opts) {
    consumeCalls.push({ key, cost, opts })
    if (remaining > 0) {
      remaining--
      return { allowed: true, total: 1, remaining: 0, resetAt: new Date(1700000000500) }
    }
    return { allowed: false, total: 1, remaining: 0, resetAt: new Date(1700000000500), retryAfter: 12 }
  },
})
const rlAllow = makeRes({ session: { userId: 'u7' } })
await rlMw({ ip: '1.2.3.4' }, rlAllow.res, rlAllow.next)
const rlBlock = makeRes({ session: { userId: 'u7' } })
await rlMw({ ip: '1.2.3.4' }, rlBlock.res, rlBlock.next)

out.rateLimit = {
  noProviderNext: rlNoProv.rec.nextArgs.length,
  allowed: rlAllow.rec,
  blocked: rlBlock.rec,
  consumeCalls,
}

reset()
process.stdout.write(JSON.stringify(out))
