import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import * as bond from '@molecule/api-bond'
import * as config from '@molecule/api-config'
import * as db from '@molecule/api-database'
import * as errorTracking from '@molecule/api-error-tracking'
import * as jwtSession from '@molecule/api-jwt/session.js'
import * as bodyParser from '@molecule/api-middleware-body-parser'
import * as bodyParserHono from '@molecule/api-middleware-body-parser-hono'
import * as cookieParser from '@molecule/api-middleware-cookie-parser'
import * as cookieParserHono from '@molecule/api-middleware-cookie-parser-hono'
import * as cors from '@molecule/api-middleware-cors'
import * as corsHono from '@molecule/api-middleware-cors-hono'
import * as password from '@molecule/api-password'
import * as lifecycleExpress from '@molecule/api-process-lifecycle-express'
import * as resource from '@molecule/api-resource'
import * as serverExpress from '@molecule/api-server-default-express'
import * as serverHono from '@molecule/api-server-default-hono'
import { z } from 'zod'

const quietLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
bond.bond('logger', quietLogger)

if (!process.env.JWT_PRIVATE_KEY) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  process.env.JWT_PRIVATE_KEY = privateKey
  process.env.JWT_PUBLIC_KEY = publicKey
}
process.env.FILE_UPLOAD_PATH ||= tmpdir()

// Dynamic-import bond bundles after quietLogger and ephemeral keys are set so import-time logs/disk writes stay clean.
const bondsExpress = await import('@molecule/api-bonds-default-express')
const bondsHono = await import('@molecule/api-bonds-default-hono')

function mockRes(locals = {}) {
  const state = { status: 200, headers: {}, body: null, sent: false, listeners: {} }
  const res = {
    locals,
    get statusCode() {
      return state.status
    },
    get headersSent() {
      return state.sent
    },
    status(code) {
      state.status = code
      return res
    },
    set(map) {
      for (const [k, v] of Object.entries(map)) state.headers[k.toLowerCase()] = v
      return res
    },
    setHeader(k, v) {
      state.headers[k.toLowerCase()] = v
    },
    getHeader(k) {
      return state.headers[k.toLowerCase()]
    },
    json(body) {
      state.body = body
      state.sent = true
    },
    send(body) {
      state.body = body
      state.sent = true
    },
    on(ev, fn) {
      ;(state.listeners[ev] ||= []).push(fn)
    },
    once(ev, fn) {
      ;(state.listeners[ev] ||= []).push(fn)
    },
    emit(ev) {
      for (const fn of state.listeners[ev] || []) fn()
    },
    _state: state,
  }
  return res
}

// =========================================================================
// 1. @molecule/api-resource
// =========================================================================
const rows = new Map()
const queryCalls = []
let failNextCreate = null
const mockStore = {
  async create(table, data) {
    if (failNextCreate) {
      const err = failNextCreate
      failNextCreate = null
      throw err
    }
    rows.set(`${table}:${data.id}`, { ...data })
    return { affected: 1 }
  },
  async findById(table, id) {
    return rows.get(`${table}:${id}`) ?? null
  },
  async findMany(table, opts) {
    queryCalls.push({ table, opts })
    return [...rows.values()]
  },
  async updateById(table, id, data) {
    const key = `${table}:${id}`
    if (!rows.has(key)) return { affected: 0 }
    rows.set(key, { ...rows.get(key), ...data })
    return { affected: 1 }
  },
  async deleteById(table, id) {
    return { affected: rows.delete(`${table}:${id}`) ? 1 : 0 }
  },
}
db.setStore(mockStore)

const widgetSchema = resource.schema.basePropsSchema.extend({ name: z.string().min(2) })
const widgetDesc = { name: 'Widget', tableName: 'widgets', schema: widgetSchema }
const createWidget = resource.create(widgetDesc)
const readWidget = resource.read(widgetDesc)
const queryWidget = resource.query(widgetDesc)
const updateWidget = resource.update({
  name: 'Widget',
  tableName: 'widgets',
  schema: resource.schema.partial(widgetSchema),
})
const deleteWidget = resource.del(widgetDesc)

const fixedId = '550e8400-e29b-41d4-a716-446655440000'
const rCreated = await createWidget({
  id: fixedId,
  props: { name: 'Alpha', createdAt: '2000-01-01T00:00:00.000Z' },
})
const rInvalidCreate = await createWidget({ props: { name: 'x' } })
failNextCreate = Object.assign(new Error('dup'), { statusCode: 409 })
const rConflictCreate = await createWidget({ props: { name: 'Beta' } })
const rReadCached = await readWidget({ id: fixedId, props: { id: fixedId, name: 'Cached' } })
const rReadDb = await readWidget({ id: fixedId })
const rReadMissing = await readWidget({ id: 'missing-id' })
const rQueryDefault = await queryWidget({ query: {} })
const rQueryFiltered = await queryWidget({
  query: {
    limit: '25',
    orderBy: 'createdAt',
    orderDirection: 'asc',
    before: { updatedAt: '2026-12-31T00:00:00.000Z' },
    after: { createdAt: '2026-01-01T00:00:00.000Z' },
  },
})
const rQueryInvalid = await queryWidget({ query: { limit: '0' } })
const rUpdated = await updateWidget({ id: fixedId, props: { name: 'Alpha 2' } })
const rUpdateMissing = await updateWidget({ id: 'missing-id', props: { name: 'Ghost' } })
const rDeleted = await deleteWidget({ id: fixedId })
const rDeleteMissing = await deleteWidget({ id: fixedId })

const adaptedMapped = resource.adaptHandler(
  async (req) => ({ statusCode: 201, headers: { 'x-orig': '1' }, body: { got: req.body } }),
  {
    mapRequest: (req) => ({ body: req.body.wrapped }),
    mapResponse: (result) => ({ ...result, body: { envelope: result.body } }),
  },
)
const rAdapted = await adaptedMapped({ body: { wrapped: 'hello' } }, {})
const adaptedEarly = resource.adaptHandler(
  async () => {
    throw new Error('should not run')
  },
  {
    mapRequest: () => ({ response: { statusCode: 422, body: { early: true } } }),
    mapResponse: (result) => ({ ...result, body: { ...result.body, mapped: true } }),
  },
)
const rAdaptedEarly = await adaptedEarly({ body: {} }, {})

const rh1 = mockRes()
let rh1Next = 0
await resource.createRequestHandler(async () => ({
  statusCode: 201,
  headers: { 'X-Test': 'ok' },
  body: { ok: true },
}))({}, rh1, () => rh1Next++)

const rh2 = mockRes()
let rh2Next = 0
await resource.createRequestHandler(async () => null)({}, rh2, () => rh2Next++)

const rh3 = mockRes()
let rh3Err = null
await resource.createRequestHandler(async () => {
  throw new Error('boom')
})({}, rh3, (err) => {
  rh3Err = err
})

const reqUserRes = mockRes()
const rReqUserMissing = resource.requireUser(reqUserRes)
const rReqUserPresent = resource.requireUser(mockRes({ session: { userId: 'u-1' } }))
const rSendErrors = []
for (const fn of [
  (r) => resource.sendUnauthorized(r),
  (r) => resource.sendForbidden(r),
  (r) => resource.sendNotFound(r, 'widget.notFound', 'Widget not found'),
  (r) =>
    resource.sendValidationError(r, 'widget.invalid', [{ path: ['name'], message: 'Too short' }]),
  (r) => resource.sendServerError(r, 'widget.failed', 'Failed', new Error('db')),
]) {
  const r = mockRes()
  fn(r)
  rSendErrors.push({ status: r._state.status, body: r._state.body })
}
const rRespondTagged = mockRes()
resource.respondError(
  rRespondTagged,
  Object.assign(new Error('Missing Stripe key'), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  }),
  { status: 500, message: 'Fallback', errorKey: 'fallback.err' },
)
const rRespondUntagged = mockRes()
resource.respondError(rRespondUntagged, new Error('secret'), {
  status: 500,
  message: 'Fallback',
  errorKey: 'fallback.err',
})

const rlCalls = []
let rlCount = 0
bond.bond('rate-limit', {
  async consume(key, cost, opts) {
    rlCalls.push({ key, cost: cost ?? null, opts: opts ?? null })
    rlCount++
    return rlCount === 1
      ? { allowed: true, total: 1, remaining: 0, resetAt: new Date(5000) }
      : { allowed: false, total: 1, remaining: 0, resetAt: new Date(5000), retryAfter: 3 }
  },
})
const rlMw = resource.rateLimitResourceRoute('widgets:create', resource.getUserId)
const rlRes1 = mockRes({ session: { userId: 'u-9' } })
const rlRes2 = mockRes({ session: { userId: 'u-9' } })
let rlNext = 0
await rlMw({ ip: '10.0.0.1' }, rlRes1, () => rlNext++)
await rlMw({ ip: '10.0.0.1' }, rlRes2, () => rlNext++)
bond.unbond('rate-limit')

const resourceOut = {
  i18nRegistered: resource.i18nRegistered,
  createdStatus: rCreated.statusCode,
  createdName: rCreated.body.props.name,
  createdId: rCreated.body.props.id,
  createdOverwroteTimestamp: rCreated.body.props.createdAt !== '2000-01-01T00:00:00.000Z',
  invalidCreate: { status: rInvalidCreate.statusCode, errorKey: rInvalidCreate.body.errorKey },
  conflictCreate: rConflictCreate,
  readCached: rReadCached,
  readDbName: rReadDb.body.props.name,
  readMissing: rReadMissing,
  queryCalls,
  queryDefaultStatus: rQueryDefault.statusCode,
  queryFilteredStatus: rQueryFiltered.statusCode,
  queryInvalid: { status: rQueryInvalid.statusCode, errorKey: rQueryInvalid.body.errorKey },
  updatedStatus: rUpdated.statusCode,
  updatedName: rUpdated.body.props.name,
  updateMissing: rUpdateMissing,
  deleted: rDeleted,
  deleteMissing: rDeleteMissing,
  adapted: rAdapted,
  adaptedEarly: rAdaptedEarly,
  requestHandler: {
    sent: {
      status: rh1._state.status,
      headers: rh1._state.headers,
      body: rh1._state.body,
      next: rh1Next,
    },
    fallthrough: { sent: rh2._state.sent, next: rh2Next },
    errorNext: rh3Err,
  },
  routeHelpers: {
    reqUserMissing: {
      id: rReqUserMissing,
      status: reqUserRes._state.status,
      body: reqUserRes._state.body,
    },
    reqUserPresent: rReqUserPresent,
    paramSingle: resource.getParamId({ params: { id: 'abc' } }),
    paramArray: resource.getParamId({ params: { id: ['first', 'second'] } }),
    queryStrings: [
      resource.queryString('  hi  '),
      resource.queryString('   '),
      resource.queryString(42),
    ],
    queryLimits: [
      resource.queryLimit('25'),
      resource.queryLimit('500'),
      resource.queryLimit('0'),
      resource.queryLimit('x'),
    ],
    queryOffsets: [
      resource.queryOffset('10'),
      resource.queryOffset('-3'),
      resource.queryOffset(undefined),
    ],
    sendErrors: rSendErrors,
  },
  respondError: {
    tagged: { status: rRespondTagged._state.status, body: rRespondTagged._state.body },
    untagged: { status: rRespondUntagged._state.status, body: rRespondUntagged._state.body },
  },
  rateLimit: {
    calls: rlCalls,
    nextCount: rlNext,
    firstHeaders: rlRes1._state.headers,
    secondStatus: rlRes2._state.status,
    secondHeaders: rlRes2._state.headers,
    secondBody: rlRes2._state.body,
  },
  schemas: {
    idValid: resource.idParamSchema.safeParse({ id: 'task-1' }).success,
    idEmpty: resource.idParamSchema.safeParse({ id: '' }).success,
    baseValid: resource.schema.basePropsSchema.safeParse({
      id: fixedId,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }).success,
    baseInvalid: resource.schema.basePropsSchema.safeParse({
      id: 'bad',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }).success,
    pickValid: resource.schema.pick(widgetSchema, ['name']).safeParse({ name: 'ok' }).success,
    responseValid: resource.schema
      .responseSchema(z.object({ name: z.string() }))
      .safeParse({ statusCode: 200, body: { props: { name: 'ok' } } }).success,
  },
}

// =========================================================================
// 2. @molecule/api-process-lifecycle-express
// =========================================================================
let clock = 1_000
const lc = lifecycleExpress.createProcessLifecycleProvider({
  consecutiveReadyPasses: 2,
  now: () => clock,
  logger: quietLogger,
})
const hookOrder = []
lc.registerWarmupStep({ name: 'warm-ok', run: () => {} })
lc.registerWarmupStep({
  name: 'warm-fail',
  run: () => {
    throw new Error('warm err')
  },
})
lc.registerReadinessCheck({ name: 'db', check: () => ({ ok: true, detail: 'pong' }) })
lc.registerReadinessCheck({ name: 'optional', critical: false, check: () => false })
lc.registerLivenessCheck({ name: 'loop', check: () => true })
lc.registerDrainHook({ name: 'drain-2', order: 20, run: (r) => hookOrder.push(`drain-2:${r}`) })
lc.registerDrainHook({ name: 'drain-1', order: 5, run: (r) => hookOrder.push(`drain-1:${r}`) })
lc.registerShutdownHook({ name: 'shut-2', order: 10, run: () => hookOrder.push('shut-2') })
lc.registerShutdownHook({ name: 'shut-1', order: 1, run: () => hookOrder.push('shut-1') })
lc.registerShutdownHook({
  name: 'shut-fail',
  order: 20,
  run: () => {
    throw new Error('shut boom')
  },
})

const lcBefore = {
  state: lc.state(),
  draining: lc.isDraining(),
  warm: lc.isWarm(),
  live: await lc.isLive(),
  ready: await lc.isReady(),
}
lc.markReady()
const warmupReport = await lc.runWarmup()
const readyPass1 = await lc.isReady()
const readyPass2 = await lc.isReady()
const releaseReq = lc.beginRequest()
const inFlight1 = lc.inFlightRequests()
releaseReq()
releaseReq()
const inFlight0 = lc.inFlightRequests()

const drainHeaderBefore = mockRes()
lifecycleExpress.applyDrainingResponseHeaders(lc, drainHeaderBefore, {
  'Fly-Replay': 'elsewhere=true',
})

const serverEvents = []
const exitCodes = []
const fakeServer = {
  closeIdleConnections() {
    serverEvents.push('closeIdle')
  },
  close(cb) {
    serverEvents.push('close')
    cb?.()
  },
  closeAllConnections() {
    serverEvents.push('closeAll')
  },
}
const shutdownHandle = lifecycleExpress.installGracefulShutdown({
  server: fakeServer,
  provider: lc,
  flipWaitMs: 0,
  drainTimeoutMs: 50,
  signals: [],
  logger: quietLogger,
  exit: (code) => exitCodes.push(code),
})
await shutdownHandle.stop('SIGTERM')
const drainHeaderAfter = mockRes()
lifecycleExpress.applyDrainingResponseHeaders(lc, drainHeaderAfter, {
  'Fly-Replay': 'elsewhere=true',
})
await shutdownHandle.stop('SIGINT')
shutdownHandle.uninstall()
clock += 5

const lcAfter = {
  state: lc.state(),
  draining: lc.isDraining(),
  live: await lc.isLive(),
  ready: await lc.isReady(),
}

const lifecycleOut = {
  before: lcBefore,
  warmupReport,
  readyPass1: readyPass1.ready,
  readyPass2: readyPass2.ready,
  inFlight: [inFlight1, inFlight0],
  hookOrder,
  serverEvents,
  exitCodes,
  drainHeaderBefore: drainHeaderBefore._state.headers,
  drainHeaderAfter: drainHeaderAfter._state.headers,
  after: lcAfter,
  flipMath: {
    none: lifecycleExpress.derivedFlipWaitMs({}),
    derived: lifecycleExpress.derivedFlipWaitMs({ intervalMs: 15000, timeoutMs: 2000 }),
    mismatch: lifecycleExpress.checkHealthcheckConsistency({
      declaration: { intervalMs: 15000, timeoutMs: 2000 },
      flipWaitMs: 5000,
    }),
    consistent: lifecycleExpress.checkHealthcheckConsistency({
      declaration: { intervalMs: 15000, timeoutMs: 2000 },
      flipWaitMs: 49000,
    }),
  },
}

// =========================================================================
// 3. @molecule/api-server-default-express
// =========================================================================
const capturedErrors = []
errorTracking.setProvider({
  captureException(err, ctx) {
    capturedErrors.push({ message: err instanceof Error ? err.message : String(err), ctx })
  },
  captureMessage() {},
})

const classified = {
  tagged: serverExpress.classifyTaggedError(
    Object.assign(new Error('Stripe missing'), {
      statusCode: 503,
      errorKey: 'config.notConfigured',
    }),
  ),
  parseFailed: serverExpress.classifyTaggedError({ type: 'entity.parse.failed' }),
  tooLarge: serverExpress.classifyTaggedError({ type: 'entity.too.large' }),
  untagged: serverExpress.classifyTaggedError({ statusCode: 403, message: 'AWS denied' }),
}
const errCases = []
for (const err of [
  'Unauthorized',
  'Unauthorized.',
  Object.assign(new Error('Missing Stripe key'), {
    statusCode: 503,
    errorKey: 'config.notConfigured',
  }),
  new Error('secret pg connection string'),
]) {
  const r = mockRes()
  serverExpress.errorMiddleware(err, { method: 'POST', originalUrl: '/api/items' }, r, () => {})
  errCases.push({ status: r._state.status, body: r._state.body })
}
const prevNodeEnv = process.env.NODE_ENV
process.env.NODE_ENV = 'development'
const secDev = mockRes()
serverExpress.securityHeadersMiddleware({}, secDev, () => {})
process.env.NODE_ENV = 'production'
const secProd = mockRes()
serverExpress.securityHeadersMiddleware({}, secProd, () => {})
process.env.NODE_ENV = prevNodeEnv

const serverExpressOut = {
  classified,
  errCases,
  capturedErrors: [...capturedErrors],
  secDev: secDev._state.headers,
  secProd: secProd._state.headers,
}

// =========================================================================
// 4. @molecule/api-server-default-hono
// =========================================================================
capturedErrors.length = 0
bond.unbond('middleware:body-parser')
bond.unbond('middleware:cookie-parser')
bond.unbond('middleware:cors')
let honoMissingBondsErr = null
try {
  await serverHono.createServer({ mount: () => {} })
} catch (e) {
  honoMissingBondsErr = e.message
}

bodyParser.setBodyParser(bodyParserHono.provider)
cookieParser.setCookieParser(cookieParserHono.cookieParserFactory())
cors.setCors(corsHono.corsFactory({ origin: ['https://app.test'], credentials: true }))

const honoApp = await serverHono.createServer({
  production: true,
  mount(router) {
    router.get('/ping', (req, res) => res.json({ query: req.query }))
    router.post('/echo', (req, res) => res.json({ body: req.body, rawBody: req.rawBody }))
    router.get('/unauth', (_req, res, next) => {
      res.setHeader('authorization', 'Bearer leak')
      next('Unauthorized.')
    })
    router.get('/tagged', () => {
      throw Object.assign(new Error('Config missing'), {
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
    })
    router.get('/boom', () => {
      throw new Error('db password leak')
    })
  },
})

async function callHono(path, init = {}) {
  const response = await honoApp.fetch(new Request(`http://hono.local${path}`, init))
  return {
    status: response.status,
    contentType: response.headers.get('content-type'),
    xFrame: response.headers.get('x-frame-options'),
    hsts: response.headers.get('strict-transport-security'),
    authorization: response.headers.get('authorization'),
    body: await response.text(),
  }
}

const serverHonoOut = {
  missingBondsErr: honoMissingBondsErr,
  health: await callHono('/health'),
  ping: await callHono('/api/ping?tag=a&tag=b'),
  echo: await callHono('/api/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hello: 'hono' }),
  }),
  unauth: await callHono('/api/unauth'),
  tagged: await callHono('/api/tagged'),
  boom: await callHono('/api/boom'),
  notFound: await callHono('/api/missing'),
  capturedErrors: [...capturedErrors],
}

// =========================================================================
// 5. @molecule/api-bonds-default-express
// =========================================================================
rows.clear()
rows.set('docs:doc-1', { id: 'doc-1', owner_id: 'u-1', user_id: 'u-1', title: 'Owned' })
const bReqUserMissRes = mockRes()
const bReqUserMiss = bondsExpress.requireUser(bReqUserMissRes)
const bReqAuthRes = mockRes()
let bReqAuthNext = 0
bondsExpress.requireAuth({}, bReqAuthRes, () => bReqAuthNext++)
const bValRes = mockRes()
bondsExpress.validationError(bValRes, [{ path: ['title'], message: 'required' }])
const bIntRes = mockRes()
bondsExpress.internalError(bIntRes, new Error('cause'))

const authEvents = []
bond.bond('analytics', {
  async track(ev) {
    authEvents.push(ev)
  },
})
const authTrackMw = bondsExpress.trackAuthEvent('user.login')
const authOkRes = mockRes()
authOkRes.status(200)
authTrackMw({ method: 'POST', params: { id: 'u-7' } }, authOkRes, () => {})
authOkRes.emit('finish')
const authFailRes = mockRes()
authFailRes.status(401)
authTrackMw({ method: 'POST', params: { id: 'u-7' } }, authFailRes, () => {})
authFailRes.emit('finish')

const bondsExpressOut = {
  reqUserMiss: {
    id: bReqUserMiss,
    status: bReqUserMissRes._state.status,
    body: bReqUserMissRes._state.body,
  },
  reqUserHit: bondsExpress.requireUser(mockRes({ session: { userId: 'u-2' } })),
  paramId: [
    bondsExpress.getParamId({ params: { id: 'p1' } }),
    bondsExpress.getParamId({ params: { id: ['p2', 'p3'] } }),
  ],
  ownership: {
    match: await bondsExpress.requireOwnership('docs', 'doc-1', 'u-1'),
    wrong: await bondsExpress.requireOwnership('docs', 'doc-1', 'u-2'),
    missing: await bondsExpress.requireOwnership('docs', 'doc-x', 'u-1'),
    userMatch: await bondsExpress.requireUserOwnership('docs', 'doc-1', 'u-1'),
    userWrong: await bondsExpress.requireUserOwnership('docs', 'doc-1', 'u-2'),
  },
  requireAuth: {
    status: bReqAuthRes._state.status,
    body: bReqAuthRes._state.body,
    next: bReqAuthNext,
  },
  validationError: { status: bValRes._state.status, body: bValRes._state.body },
  internalError: { status: bIntRes._state.status, body: bIntRes._state.body },
  schemas: {
    idValid: bondsExpress.idParamSchema.safeParse({ id: 'abc' }).success,
    idEmpty: bondsExpress.idParamSchema.safeParse({ id: '' }).success,
    uuidValid: bondsExpress.uuidParamSchema.safeParse({ id: fixedId }).success,
    uuidInvalid: bondsExpress.uuidParamSchema.safeParse({ id: 'abc' }).success,
  },
  authEvents,
}

// =========================================================================
// 6. @molecule/api-bonds-default-hono
// =========================================================================
bond.reset()
bond.bond('logger', quietLogger)
let honoHalfDbErr = null
try {
  bondsHono.setupDefaultBonds({ pool: {}, env: { JWT_HMAC_SECRET: 's'.repeat(32) } })
} catch (e) {
  honoHalfDbErr = e.message
}
let honoNoJwtErr = null
try {
  bondsHono.setupDefaultBonds({ env: {} })
} catch (e) {
  honoNoJwtErr = e.message
}
bondsHono.setupDefaultBonds({
  env: { JWT_HMAC_SECRET: 'a'.repeat(32), APP_ORIGIN: 'https://hono.test' },
})
const honoToken = await jwtSession.sign({ sub: 'u-hono' })
const honoVerified = await jwtSession.verify(honoToken)
const honoHash = await password.hash('correct-horse')
const honoPwMatch = await password.compare('correct-horse', honoHash)

const bondsHonoOut = {
  halfDbErr: honoHalfDbErr,
  noJwtErr: honoNoJwtErr,
  bonded: [
    'config',
    'jwt',
    'password',
    'rate-limit',
    'email',
    'device',
    'middleware:body-parser',
    'middleware:body-parser:json-factory',
    'middleware:cookie-parser',
    'middleware:cookie-parser:factory',
    'middleware:cors',
    'middleware:cors:factory',
  ].map((slot) => [slot, bond.isBonded(slot)]),
  configOrigin: config.get('APP_ORIGIN'),
  jwtSub: honoVerified.sub,
  passwordMatches: honoPwMatch,
}

console.log(
  JSON.stringify({
    resource: resourceOut,
    processLifecycleExpress: lifecycleOut,
    serverDefaultExpress: serverExpressOut,
    serverDefaultHono: serverHonoOut,
    bondsDefaultExpress: bondsExpressOut,
    bondsDefaultHono: bondsHonoOut,
  }),
)
