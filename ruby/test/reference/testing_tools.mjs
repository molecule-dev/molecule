import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DEFAULT_STATES,
  FIXTURE_NOW,
  MAX_MOCK_DELAY_MS,
  applySemanticRules,
  buildFixtureSet,
  buildMockFixtureSet,
  compileFixtureRoutes,
  compileRoutePath,
  createMockServer,
  createSeededRandom,
  fixtureResponse,
  futureDate,
  generateFixtures,
  generateRecord,
  generateRecords,
  getAppDataPool,
  getResponseBody,
  getStatusCode,
  loadFixturesFromDirectory,
  matchFixtureRoute,
  paramCount,
  parseState,
  pick,
  randomDollars,
  randomInt,
  recentDate,
  scanHandlers,
  seedFromPath,
  seededUUID,
  serializeFixtureSet,
  toApiPath,
  unmatchedFixtureResponse,
  walkSchema,
} from '@molecule/api-mock-server'
import {
  DEFAULT_FIXTURE_AUTH_ENDPOINTS,
  createFixtureFetch,
  defaultPersona,
} from '@molecule/api-mock-server/browser'
import {
  createDeferred,
  createDeviceFixture,
  createMany,
  createMockCache,
  createMockDatabase,
  createMockEmail,
  createMockLogger,
  createMockQueue,
  createSessionFixture,
  createSpy,
  createUserFixture,
  expectThrows,
  randomEmail,
  randomString,
  randomUUID,
  waitFor,
} from '@molecule/api-testing'

// --- 1. mock-server ---
const seed = seedFromPath('online-store', '/products')
const rng = createSeededRandom(seed)
const rngSamples = Array.from({ length: 8 }, () => rng())
const rng2 = createSeededRandom(12345)
const seedHelpers = {
  fixtureNow: FIXTURE_NOW.toISOString(),
  seed,
  rngSamples,
  pick: pick(rng2, ['alpha', 'beta', 'gamma', 'delta']),
  randomInt: randomInt(rng2, 10, 50),
  randomDollars: randomDollars(rng2, 5, 250),
  recentDate: recentDate(rng2, 30),
  futureDate: futureDate(rng2, 90),
  uuid: seededUUID(rng2),
}

const semanticFields = [
  'id',
  'first_name',
  'last_name',
  'name',
  'title',
  'email',
  'amount',
  'currency',
  'description',
  'category',
  'institution',
  'status',
  'created_at',
  'target_date',
  'totalRevenue',
  'totalPosts',
  'streakDays',
  'rating',
  'year',
  'color',
  'sku',
  'tags',
  'city',
  'postal_code',
  'image_url',
  'product_name',
  'unknownField',
]
const semRng = createSeededRandom(999)
const semanticValues = Object.fromEntries(
  semanticFields.map((f, i) => [f, applySemanticRules(f, semRng, i) ?? null]),
)

const testSchema = {
  type: 'ZodObject',
  shape: {
    name: { type: 'ZodString' },
    amount: { type: 'ZodNumber', constraints: { positive: true } },
    qty: { type: 'ZodNumber', constraints: { min: 1, max: 10, int: true } },
    active: { type: 'ZodBoolean' },
    role: { type: 'ZodEnum', enumValues: ['admin', 'member', 'guest'] },
    note: { type: 'ZodOptional', innerType: { type: 'ZodString' } },
    tier: { type: 'ZodDefault', defaultValue: 'pro', innerType: { type: 'ZodString' } },
    items: { type: 'ZodArray', constraints: { min: 2 }, elementType: { type: 'ZodString' } },
  },
}
const walkRng = createSeededRandom(777)
const walkerOut = {
  walked: walkSchema(testSchema, 'root', walkRng, 0),
  record: generateRecord(testSchema, createSeededRandom(555), 0),
  records: generateRecords(testSchema, 2, 'demo', '/items'),
}

const tmpDir = await mkdtemp(join(tmpdir(), 'mock-ref-'))
let mockServerOut
try {
  const fixDir = join(tmpDir, 'fixtures')
  const handDir = join(tmpDir, 'handlers')
  await mkdir(fixDir, { recursive: true })
  await mkdir(handDir, { recursive: true })

  await writeFile(
    join(fixDir, 'products.json'),
    JSON.stringify([
      { id: 'p-1', name: 'Headphones', price: 100 },
      { id: 'p-2', name: 'Watch', price: 250 },
    ]),
  )
  await writeFile(
    join(fixDir, 'users.json'),
    JSON.stringify([{ id: 'u-1', name: 'Ada Lovelace', email: 'ada@example.com' }]),
  )
  await writeFile(
    join(fixDir, 'cart.json'),
    JSON.stringify([{ id: 'c-1', quantity: 2, product: { id: 'p-1', price: 1000 } }]),
  )
  await writeFile(
    join(fixDir, 'reports.json'),
    JSON.stringify({ 'sales-summary': { total: 5000, orders: 42 } }),
  )
  await writeFile(
    join(fixDir, 'admin.json'),
    JSON.stringify({ dashboard: { activeUsers: 12 }, audit: [{ id: 'a-1', action: 'login' }] }),
  )

  await writeFile(
    join(handDir, 'index.ts'),
    `router.use('/products', products)\nrouter.use('/analytics', analytics)\n`,
  )
  await writeFile(
    join(handDir, 'products.ts'),
    `const createSchema = z.object({ name: z.string().min(2), price: z.number().positive(), status: z.enum(['active', 'draft']).default('active') })\n` +
      `router.get('/', async (req, res) => { const userId = getUserId(res); res.json({ data: items, total: 2 }) })\n` +
      `router.post('/', validateBody(createSchema), async (req, res) => { res.json(created) })\n`,
  )
  await writeFile(
    join(handDir, 'analytics.ts'),
    `router.get('/summary', async (req, res) => { res.json({ totalRevenue, totalViews, points }) })\n`,
  )

  const pool = loadFixturesFromDirectory(fixDir, 'store')
  const cachedPool = getAppDataPool(fixDir, 'store')
  const scanned = scanHandlers(handDir, 'store')
  const fromScan = buildFixtureSet('store', scanned.endpoints, fixDir)
  const fromDir = generateFixtures(fixDir, 'store')
  const built = buildMockFixtureSet({
    appType: 'store',
    fixturesPath: fixDir,
    handlersPath: handDir,
    logging: false,
  })
  const serialized = serializeFixtureSet(built)
  const routes = compileFixtureRoutes(built.endpoints.entries())

  const server = await createMockServer({
    appType: 'store',
    fixturesPath: fixDir,
    handlersPath: handDir,
    port: 0,
    logging: false,
  })
  const base = `http://${server.host}:${server.port}`
  const rHealth = await (await fetch(`${base}/health`)).json()
  const rProducts = await (await fetch(`${base}/api/products`)).json()
  const rEmpty = await (await fetch(`${base}/api/products?_state=empty`)).json()
  const rBadStateResp = await fetch(`${base}/api/products?_state=bogus`)
  const rBadStateHeader = rBadStateResp.headers.get('x-mock-invalid-state')
  const rUnmatchedResp = await fetch(`${base}/api/does-not-exist`)
  const rUnmatchedHeader = rUnmatchedResp.headers.get('x-mock-unmatched')
  const rUnmatchedBody = await rUnmatchedResp.json()
  server.setState('GET /products', { state: 'error', statusCode: 503 })
  const rOverride = await fetch(`${base}/api/products?_state=success`)
  const rOverrideStatus = rOverride.status
  server.clearState('GET /products')
  const rClearedStatus = (await fetch(`${base}/api/products`)).status
  await server.close()

  const fixedNow = () => new Date('2026-04-01T12:00:00.000Z')
  const fFetch = createFixtureFetch({
    fixtures: serialized,
    now: fixedNow,
    origin: 'http://localhost',
  })
  const ffMe = await (await fFetch('/api/users/me')).json()
  const ffLogout = await fFetch('/api/users/logout', { method: 'POST' })
  const ffSignedOutMe = (await fFetch('/api/users/me')).status
  const ffLogin = await (await fFetch('/api/users/login', { method: 'POST' })).json()
  const ffDetail = await (await fFetch('/api/products/p-2')).json()
  const ffPatch = await (
    await fFetch('/api/products/p-2', { method: 'PATCH', body: JSON.stringify({ price: 299 }) })
  ).json()

  mockServerOut = {
    seedHelpers,
    semanticValues,
    walkerOut,
    states: {
      defaults: DEFAULT_STATES,
      maxDelay: MAX_MOCK_DELAY_MS,
      codes: [
        getStatusCode({ state: 'success' }, 'GET'),
        getStatusCode({ state: 'success' }, 'POST'),
        getStatusCode({ state: 'success' }, 'DELETE'),
        getStatusCode({ state: 'empty' }, 'GET'),
        getStatusCode({ state: 'error' }, 'GET'),
        getStatusCode({ state: 'unauthorized' }, 'GET'),
        getStatusCode({ state: 'success', statusCode: 202 }, 'POST'),
      ],
      parsed: ['success', 'empty', 'error', 'unauthorized', 'other'].map(parseState),
      bodyDel: getResponseBody({ state: 'success' }, 'DELETE', {
        successResponse: [1],
        emptyResponse: [],
        errorResponse: { error: 'e' },
      }),
      bodyUnauth: getResponseBody({ state: 'unauthorized' }, 'GET', {
        successResponse: [1],
        emptyResponse: [],
        errorResponse: { error: 'e' },
      }),
    },
    router: {
      apiPaths: [toApiPath('/posts'), toApiPath('/api/posts')],
      paramCounts: [paramCount('/api/posts'), paramCount('/api/posts/:id/comments/:cid')],
      compiledParams: compileRoutePath('/api/posts/:id/comments/:cid').paramNames,
      matchProducts: matchFixtureRoute(routes, 'GET', '/api/products')?.route.key,
      matchAnalytics: matchFixtureRoute(routes, 'GET', '/api/analytics/summary')?.route.key,
      matchCart: matchFixtureRoute(routes, 'GET', '/api/cart')?.route.key,
      unmatched: [
        unmatchedFixtureResponse('GET', undefined),
        unmatchedFixtureResponse('DELETE', undefined),
        unmatchedFixtureResponse('POST', undefined),
        unmatchedFixtureResponse('GET', { state: 'error' }),
      ],
      respSuccess: fixtureResponse(built.endpoints.get('GET /api/cart'), 'GET', {
        state: 'success',
      }),
    },
    poolResourceKeys: Object.keys(pool.resources).sort(),
    poolReportKeys: Object.keys(pool.reports).sort(),
    cachedSameKeys: Object.keys(cachedPool.resources).sort(),
    scannedEndpoints: scanned.endpoints.map((e) => ({
      method: e.method,
      path: e.path,
      requiresAuth: e.requiresAuth,
      hints: e.responseHints,
      bodySchema: e.bodySchema ?? null,
    })),
    fromScanKeys: [...fromScan.endpoints.keys()].sort(),
    fromDirKeys: [...fromDir.endpoints.keys()].sort(),
    builtKeys: [...built.endpoints.keys()].sort(),
    analyticsSummary: built.endpoints.get('GET /api/analytics/summary')?.successResponse,
    cartEnvelope: built.endpoints.get('GET /api/cart')?.successResponse,
    http: {
      rHealth,
      rProducts,
      rEmpty,
      rBadStateHeader,
      rUnmatchedHeader,
      rUnmatchedBody,
      rOverrideStatus,
      rClearedStatus,
    },
    browser: {
      authDefaults: DEFAULT_FIXTURE_AUTH_ENDPOINTS,
      persona: defaultPersona(serialized),
      ffMe,
      ffLogoutStatus: ffLogout.status,
      ffSignedOutMe,
      ffLogin,
      ffDetail,
      ffPatch,
    },
  }
} finally {
  await rm(tmpDir, { recursive: true, force: true })
}

// --- 2. testing ---
const db = createMockDatabase()
db.setQueryResult({ rows: [{ id: 99 }], rowCount: 1 })
db.setQueryResultOnce({ rows: [{ id: 1 }], rowCount: 1 })
db.setQueryResultOnce({ rows: [{ id: 2 }], rowCount: 1 })
const q1 = await db.query('SELECT 1', [1])
const conn = await db.connect()
const q2 = await conn.query('SELECT 2')
const tx = await db.transaction()
const q3 = await tx.query('SELECT 3')
await tx.commit()
const dbStats = db.stats()
const dbQueries = [...db.queries]
db.reset()
const qAfterReset = await db.query('SELECT 4')

const cache = createMockCache()
await cache.set('a', 1, { tags: ['t1'] })
await cache.setMany(
  [
    ['b', 2],
    ['c', 3],
  ],
  { tags: ['t1', 't2'] },
)
const cacheHasA = await cache.has('a')
const cacheMany = Object.fromEntries(await cache.getMany(['a', 'b', 'missing']))
const cacheDelA = await cache.delete('a')
const cacheOrSet = await cache.getOrSet('d', async () => 42)
await cache.invalidateTag('t1')
const cacheAfterTag = [await cache.get('b'), await cache.get('d')]

const email = createMockEmail()
const mailRes = await email.sendMail({
  to: ['a@x.com', { address: 'b@x.com' }],
  subject: 'Hi',
  text: 'yo',
})
email.failNext(new Error('SMTP down'))
let mailErr = null
try {
  await email.sendMail({ to: 'c@x.com', subject: 'Fail' })
} catch (e) {
  mailErr = e.message
}
const mailAfterFail = await email.sendMail({ to: 'c@x.com', subject: 'Ok' })

const logger = createMockLogger()
logger.info('hello', 1)
logger.error('boom', { code: 5 })
const logInfo = logger
  .getLogsByLevel('info')
  .map((l) => ({ level: l.level, message: l.message, args: l.args }))
const logLevel = logger.getLevel()

const qProv = createMockQueue()
const qInst = qProv.queue('jobs')
const msgId = await qInst.send({ id: 'm1', body: { task: 'x' } })
const batchIds = await qInst.sendBatch([
  { id: 'm2', body: 2 },
  { id: 'm3', body: 3 },
])
const recvd = await qInst.receive({ maxMessages: 2 })
await recvd[0].ack()
const qSizeAfterAck = await qInst.size()
const qList = await qProv.listQueues()

const userFix = createUserFixture({
  id: 'u1',
  username: 'alice',
  email: 'a@b.c',
  name: 'Alice',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})
const devFix = createDeviceFixture({
  id: 'd1',
  userId: 'u1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})
const sessFix = createSessionFixture({
  userId: 'u1',
  deviceId: 'd1',
  token: 'tok',
  expiresAt: '2026-01-08T00:00:00.000Z',
})
const manyFix = createMany((i) => ({ idx: i }), 3)

let checks = 0
await waitFor(() => ++checks >= 2, { timeout: 500, interval: 5 })
const def = createDeferred()
def.resolve('done!')
const defVal = await def.promise
const caughtSentinel = await expectThrows(() => {
  throw new Error('Expected function to throw')
})
const spy = createSpy((x) => {
  if (x < 0) throw new Error('neg')
  return x * 2
})
const spyOk = spy(5)
try {
  spy(-1)
} catch {}

const testingOut = {
  db: { q1, q2, q3, dbStats, dbQueries, qAfterReset },
  cache: { cacheHasA, cacheMany, cacheDelA, cacheOrSet, cacheAfterTag },
  email: {
    accepted: mailRes.accepted,
    rejected: mailRes.rejected,
    response: mailRes.response,
    sentCount: email.sentMessages.length,
    mailErr,
    afterFailAccepted: mailAfterFail.accepted,
  },
  logger: { logInfo, logLevel, totalLogs: logger.logs.length },
  queue: { msgId, batchIds, recvdIds: recvd.map((r) => r.id), qSizeAfterAck, qList },
  fixtures: { userFix, devFix, sessFix, manyFix },
  helpers: {
    waitForChecks: checks,
    defVal,
    caughtSentinelMsg: caughtSentinel.message,
    spyOk,
    spyCount: spy.callCount,
    spyCalls: spy.calls.map((c) => ({ args: c.args, result: c.result ?? null })),
    randStrLen: randomString(12).length,
    randEmailSuffix: randomEmail().endsWith('@test.molecule.dev'),
    randUuidLen: randomUUID().length,
  },
}

console.log(JSON.stringify({ mockServer: mockServerOut, testing: testingOut }))
