import { text as readStdin } from 'node:stream/consumers'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { reset as resetBonds, isBonded, bond } from '@molecule/api-bond'
import { setStore } from '@molecule/api-database'

const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }
const input = JSON.parse((await readStdin(process.stdin)) || '{}')

async function quietImport(specifier) {
  const origLog = console.log
  const origWarn = console.warn
  const origInfo = console.info
  console.log = () => {}
  console.warn = () => {}
  console.info = () => {}
  try {
    return await import(specifier)
  } finally {
    console.log = origLog
    console.warn = origWarn
    console.info = origInfo
  }
}

function makeMockRes(session) {
  const headers = {}
  const res = {
    locals: session ? { session } : {},
    statusCode: 200,
    headersSent: false,
    body: null,
    status(code) {
      this.statusCode = code
      return this
    },
    setHeader(k, v) {
      headers[k.toLowerCase()] = v
    },
    json(data) {
      this.body = data
      this.headersSent = true
      return this
    },
    send(data) {
      this.body = data
      this.headersSent = true
      return this
    },
    headers,
  }
  return res
}

if (input.mode === 'bonds-default-express') {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'mol-bonds-express-'))
  const origCwd = process.cwd()
  process.env.FILE_UPLOAD_PATH = path.join(tmpDir, 'uploads')
  process.chdir(tmpDir)
  try {
    const {
      getUserId,
      requireUser,
      requireAuth,
      requireOwnership,
      requireUserOwnership,
      idParamSchema,
      uuidParamSchema,
    } = await quietImport('@molecule/api-bonds-default-express')

    const authedRes = makeMockRes({ userId: 'u-42' })
    const unauthedRes = makeMockRes(null)
    const uidAuthed = getUserId(authedRes)
    const uidUnauthed = getUserId(unauthedRes)
    const reqAuthed = requireUser(authedRes)
    const reqUnauthed = requireUser(unauthedRes)

    const authNext = { called: false }
    const authPassRes = makeMockRes({ userId: 'u-42' })
    requireAuth({}, authPassRes, () => {
      authNext.called = true
    })
    const authFailRes = makeMockRes(null)
    let authFailNext = false
    requireAuth({}, authFailRes, () => {
      authFailNext = true
    })

    const rows = new Map([
      ['r1', { id: 'r1', owner_id: 'u-42', user_id: 'u-42', title: 'mine' }],
      ['r2', { id: 'r2', owner_id: 'u-99', user_id: 'u-99', title: 'other' }],
    ])
    setStore({
      async findById(_t, id) {
        return rows.get(id) ?? null
      },
    })
    const ownHit = await requireOwnership('items', 'r1', 'u-42')
    const ownOther = await requireOwnership('items', 'r2', 'u-42')
    const ownMissing = await requireOwnership('items', 'r3', 'u-42')
    const userOwnHit = await requireUserOwnership('prefs', 'r1', 'u-42')
    const userOwnOther = await requireUserOwnership('prefs', 'r2', 'u-42')

    const validId = idParamSchema.safeParse({ id: 'abc' }).success
    const emptyId = idParamSchema.safeParse({ id: '' }).success
    const validUuid = uuidParamSchema.safeParse({
      id: '550e8400-e29b-41d4-a716-446655440000',
    }).success
    const badUuid = uuidParamSchema.safeParse({ id: 'not-a-uuid' }).success

    console.log(
      JSON.stringify({
        uidAuthed,
        uidUnauthed,
        reqAuthed,
        reqUnauthed,
        unauthedStatus: unauthedRes.statusCode,
        unauthedError: unauthedRes.body?.error,
        authPassCalled: authNext.called,
        authFailCalled: authFailNext,
        authFailStatus: authFailRes.statusCode,
        ownHit: { ok: ownHit.ok, title: ownHit.ok ? ownHit.row.title : null },
        ownOther: { ok: ownOther.ok, status: ownOther.ok ? 200 : ownOther.status },
        ownMissing: { ok: ownMissing.ok, status: ownMissing.ok ? 200 : ownMissing.status },
        userOwnHit: { ok: userOwnHit.ok },
        userOwnOther: { ok: userOwnOther.ok, status: userOwnOther.ok ? 200 : userOwnOther.status },
        validId,
        emptyId,
        validUuid,
        badUuid,
      }),
    )
  } finally {
    process.chdir(origCwd)
    rmSync(tmpDir, { recursive: true, force: true })
  }
} else if (input.mode === 'bonds-default-hono') {
  const { setupDefaultBonds: setupHonoBonds } = await quietImport(
    '@molecule/api-bonds-default-hono',
  )
  const testJwtSecret = Array.from({ length: 16 }, (_, i) => i.toString(16))
    .join('')
    .repeat(2)
  resetBonds()
  const errors = {}
  try {
    setupHonoBonds({ pool: {}, env: { JWT_HMAC_SECRET: testJwtSecret } })
  } catch (e) {
    errors.mismatchedDb = e.message
  }
  try {
    setupHonoBonds({ env: {} })
  } catch (e) {
    errors.missingSecret = e.message
  }

  setupHonoBonds({
    env: {
      JWT_HMAC_SECRET: testJwtSecret,
      APP_ORIGIN: 'https://app.example.com',
    },
  })
  const bonded = {
    config: isBonded('config'),
    password: isBonded('password'),
    rateLimit: isBonded('rate-limit'),
    email: isBonded('email'),
    device: isBonded('device'),
    bodyParser: isBonded('middleware:body-parser'),
    cookieParser: isBonded('middleware:cookie-parser'),
    cors: isBonded('middleware:cors'),
  }
  console.log(JSON.stringify({ errors, bonded }))
} else if (input.mode === 'server-default-express') {
  const {
    classifyTaggedError: classifyExpressError,
    errorMiddleware: expressErrorMiddleware,
    securityHeadersMiddleware: expressSecurityHeaders,
    registerServerCreatedHook: registerExpressHook,
  } = await quietImport('@molecule/api-server-default-express')
  bond('logger', silentLogger)
  const prevEnv = process.env.NODE_ENV
  const tagged = classifyExpressError({
    statusCode: 503,
    errorKey: 'config.notConfigured',
    message: 'Set STRIPE_SECRET_KEY',
  })
  const partialTagged = classifyExpressError({ statusCode: 502, message: 'aws error' })
  const parseFailed = classifyExpressError({ type: 'entity.parse.failed' })
  const tooLarge = classifyExpressError({ type: 'entity.too.large' })
  const badEncoding = classifyExpressError({ type: 'encoding.unsupported' })
  const badCharset = classifyExpressError({ type: 'charset.unsupported' })

  const unauthRes = makeMockRes()
  expressErrorMiddleware(
    'Unauthorized.',
    { method: 'GET', originalUrl: '/api/me' },
    unauthRes,
    () => {},
  )
  const taggedRes = makeMockRes()
  expressErrorMiddleware(
    { statusCode: 503, errorKey: 'config.notConfigured', message: 'Missing key' },
    { method: 'POST', originalUrl: '/api/pay' },
    taggedRes,
    () => {},
  )
  const internalRes = makeMockRes()
  expressErrorMiddleware(
    new Error('secret db password leaked'),
    { method: 'GET', originalUrl: '/api/secret' },
    internalRes,
    () => {},
  )

  process.env.NODE_ENV = 'development'
  const devSecRes = makeMockRes()
  expressSecurityHeaders({}, devSecRes, () => {})
  process.env.NODE_ENV = 'production'
  const prodSecRes = makeMockRes()
  expressSecurityHeaders({}, prodSecRes, () => {})
  process.env.NODE_ENV = prevEnv

  let hookRegistered = false
  registerExpressHook(() => {
    hookRegistered = true
  })

  console.log(
    JSON.stringify({
      tagged,
      partialTagged,
      parseFailed,
      tooLarge,
      badEncoding,
      badCharset,
      unauth: { status: unauthRes.statusCode, body: unauthRes.body },
      taggedResp: { status: taggedRes.statusCode, body: taggedRes.body },
      internal: { status: internalRes.statusCode, body: internalRes.body },
      devHeaders: devSecRes.headers,
      prodHeaders: prodSecRes.headers,
      hookRegistered,
    }),
  )
} else if (input.mode === 'server-default-hono') {
  const { setupDefaultBonds: setupHonoBonds } = await quietImport(
    '@molecule/api-bonds-default-hono',
  )
  const { createServer: createHonoServer } = await quietImport('@molecule/api-server-default-hono')
  resetBonds()
  let missingBondsError = null
  try {
    await createHonoServer({ mount: () => {} })
  } catch (e) {
    missingBondsError = e.message
  }

  const testJwtSecret = Array.from({ length: 16 }, (_, i) => i.toString(16))
    .join('')
    .repeat(2)
  const devApp = await createHonoServer({
    setup: () => setupHonoBonds({ env: { JWT_HMAC_SECRET: testJwtSecret } }),
    mount: (router) => {
      router.get('/ping', (_req, res) => res.json({ pong: true }))
    },
    production: false,
  })
  const healthRes = await devApp.fetch(new Request('http://localhost/health'))
  const healthJson = await healthRes.json()
  const pingRes = await devApp.fetch(new Request('http://localhost/api/ping'))
  const pingJson = await pingRes.json()

  const prodApp = await createHonoServer({
    setup: () => setupHonoBonds({ env: { JWT_HMAC_SECRET: testJwtSecret } }),
    mount: () => {},
    production: true,
  })
  const prodHealth = await prodApp.fetch(new Request('http://localhost/health'))

  console.log(
    JSON.stringify({
      missingBondsError,
      healthStatus: healthRes.status,
      healthStatusField: healthJson.status,
      hasTimestamp:
        typeof healthJson.timestamp === 'string' && !Number.isNaN(Date.parse(healthJson.timestamp)),
      devHeaders: {
        nosniff: healthRes.headers.get('x-content-type-options'),
        frame: healthRes.headers.get('x-frame-options'),
        xss: healthRes.headers.get('x-xss-protection'),
        referrer: healthRes.headers.get('referrer-policy'),
        csp: healthRes.headers.get('content-security-policy'),
        hsts: healthRes.headers.get('strict-transport-security'),
      },
      prodHsts: prodHealth.headers.get('strict-transport-security'),
      pingStatus: pingRes.status,
      pingBody: pingJson,
    }),
  )
}
