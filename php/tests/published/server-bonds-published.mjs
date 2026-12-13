import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const scratch = mkdtempSync(join(tmpdir(), 'php-pub-srv-'))
const prevCwd = process.cwd()
process.chdir(scratch)
process.env.FILE_UPLOAD_PATH = join(scratch, 'uploads')
process.env.LOG_LEVEL = 'silent'

try {
  const express = (await import('express')).default
  const { bond, get, isBonded, reset, unbond } = await import('@molecule/api-bond')
  const { setProvider: setErrorTracker } = await import('@molecule/api-error-tracking')
  const {
    hasBodyParser,
    getJsonParserFactory,
    getUploadParserFactory,
    setBodyParser,
    setJsonParserFactory,
  } = await import('@molecule/api-middleware-body-parser')
  const { hasCookieParser, getCookieParserFactory, setCookieParser, setCookieParserFactory } =
    await import('@molecule/api-middleware-cookie-parser')
  const { hasCors, getCorsFactory, setCors, setCorsFactory } =
    await import('@molecule/api-middleware-cors')
  const honoBody = await import('@molecule/api-middleware-body-parser-hono')
  const honoCookie = await import('@molecule/api-middleware-cookie-parser-hono')
  const honoCors = await import('@molecule/api-middleware-cors-hono')
  const expressBody = await import('@molecule/api-middleware-body-parser-express')
  const expressCookie = await import('@molecule/api-middleware-cookie-parser-express')
  const expressCors = await import('@molecule/api-middleware-cors-express')
  const {
    getProvider: getLifecycleProvider,
    registerReadinessCheck,
    resetRegistrationsForTests,
  } = await import('@molecule/api-process-lifecycle')
  const { getProvider: getConfig } = await import('@molecule/api-config')
  const { getProvider: getPassword } = await import('@molecule/api-password')
  const { getTransport: getEmail } = await import('@molecule/api-emails')
  const { sign, verify } = await import('@molecule/api-jwt/session.js')
  const { getProvider: getDataStore } = await import('@molecule/api-database').catch(() => ({}))
  const { setStore } = await import('@molecule/api-database')
  const { createServer: createHonoServer, createResourceRouter: createHonoRouter } =
    await import('@molecule/api-server-default-hono')
  const { setupDefaultBonds: setupHonoBonds } = await import('@molecule/api-bonds-default-hono')
  const {
    classifyTaggedError: classifyExpressError,
    createServerFactory,
    errorMiddleware,
    registerServerCreatedHook,
    securityHeadersMiddleware,
  } = await import('@molecule/api-server-default-express')
  const expressBonds = await import('@molecule/api-bonds-default-express')

  // --- 1. @molecule/api-server-default-express ---
  const expressClassify = [
    { statusCode: 503, errorKey: 'config.notConfigured', message: 'Stripe key missing' },
    { statusCode: 404, errorKey: 'user.notFound' },
    { statusCode: 500, message: 'AWS error without errorKey' },
    { type: 'entity.parse.failed' },
    { type: 'request.aborted' },
    { type: 'entity.too.large' },
    { type: 'encoding.unsupported' },
    { type: 'charset.unsupported' },
    new Error('plain'),
    'Unauthorized.',
  ].map((err) => classifyExpressError(err))

  const secHeaders = {}
  for (const envVal of ['test', 'production']) {
    process.env.NODE_ENV = envVal
    const hdrs = {}
    let nextCalled = false
    securityHeadersMiddleware({}, { setHeader: (k, v) => (hdrs[k.toLowerCase()] = v) }, () => {
      nextCalled = true
    })
    secHeaders[envVal] = { headers: hdrs, next: nextCalled }
  }
  process.env.NODE_ENV = 'test'

  // Exercise errorMiddleware directly
  reset()
  const expressCaptured = []
  setErrorTracker({
    init: () => {},
    captureException: (err, ctx) => {
      expressCaptured.push({
        source: ctx?.tags?.source,
        method: ctx?.request?.method,
        url: ctx?.request?.url,
      })
      return 'e1'
    },
    captureMessage: () => 'm1',
    setUser: () => {},
    setContext: () => {},
    setTag: () => {},
    setTags: () => {},
    setExtra: () => {},
    addBreadcrumb: () => {},
    withScope: (fn) => fn({}),
    startSpan: () => ({ end: () => {}, setAttribute: () => {}, setStatus: () => {} }),
    flush: async () => true,
    close: async () => true,
  })
  const errMwResults = []
  for (const input of [
    'Unauthorized',
    'Unauthorized.',
    Object.assign(new Error('Missing Stripe key'), {
      statusCode: 503,
      errorKey: 'config.notConfigured',
    }),
    { type: 'entity.too.large' },
    new Error('Sensitive DB failure'),
  ]) {
    const out = { status: 200, body: null }
    const res = {
      headersSent: false,
      status(code) {
        out.status = code
        return this
      },
      send(b) {
        out.body = b
        this.headersSent = true
      },
      json(b) {
        out.body = b
        this.headersSent = true
      },
    }
    errorMiddleware(input, { method: 'POST', originalUrl: '/api/secret' }, res, () => {})
    errMwResults.push(out)
  }

  // Exercise createServerFactory live over HTTP on 127.0.0.1:0
  resetRegistrationsForTests()
  const bootOrder = []
  let hookCalled = false
  registerServerCreatedHook(() => {
    hookCalled = true
    bootOrder.push('serverHook')
  })
  const createExpress = createServerFactory({
    runMigrations: async () => {
      bootOrder.push('migrations')
    },
    setupBonds: async () => {
      bootOrder.push('bonds')
      setBodyParser(expressBody.provider)
      setJsonParserFactory(expressBody.jsonParserFactory)
      setCookieParser(expressCookie.cookieParserFactory('a'.repeat(32)))
      setCookieParserFactory(expressCookie.cookieParserFactory)
      setCors(
        expressCors.corsFactory({
          origin: ['https://app.example.test'],
          credentials: true,
          exposedHeaders: 'authorization, set-authorization',
        }),
      )
      setCorsFactory(expressCors.corsFactory)
    },
    postBondsSetup: async () => {
      bootOrder.push('postBonds')
    },
    preBodyParser: (app) => {
      app.post('/webhooks/raw', (req, res) => {
        const chunks = []
        req.on('data', (c) => chunks.push(c))
        req.on('end', () => res.json({ raw: Buffer.concat(chunks).toString('utf8') }))
      })
    },
    preApiRouter: (app) => {
      app.get('/api/pre', (_req, res) => res.json({ pre: true }))
    },
    getRouter: async () => {
      bootOrder.push('router')
      const r = express.Router()
      r.post('/echo', (req, res) =>
        res.status(201).json({ body: req.body, rawBody: req.rawBody ?? null }),
      )
      r.get('/unauth', (_req, _res, next) => next('Unauthorized.'))
      r.get('/tagged', (_req, _res, next) =>
        next(
          Object.assign(new Error('Stripe key missing'), {
            statusCode: 503,
            errorKey: 'config.notConfigured',
          }),
        ),
      )
      r.get('/boom', (_req, _res, next) => next(new Error('leaked db error')))
      return { router: r }
    },
  })

  // Capture http.Server created inside createServerFactory by spying on listen
  const httpMod = (await import('node:http')).default
  let capturedServer
  const origCreate = httpMod.createServer
  httpMod.createServer = (...args) => {
    capturedServer = origCreate(...args)
    return capturedServer
  }
  await createExpress(0)
  httpMod.createServer = origCreate
  await new Promise((resolve) =>
    capturedServer.listening ? resolve() : capturedServer.once('listening', resolve),
  )
  const expressPort = capturedServer.address().port
  const expressBase = `http://127.0.0.1:${expressPort}`

  const expressLive = {}
  try {
    const h = await fetch(`${expressBase}/health`)
    expressLive.health = {
      status: h.status,
      bodyStatus: (await h.json()).status,
      xFrame: h.headers.get('x-frame-options'),
      xContentType: h.headers.get('x-content-type-options'),
    }
    const live = await fetch(`${expressBase}/health/live`)
    expressLive.live = {
      status: live.status,
      cacheControl: live.headers.get('cache-control'),
      bodyStatus: (await live.json()).status,
    }
    const readyFirst = await fetch(`${expressBase}/health/ready`)
    expressLive.readyFirst = {
      status: readyFirst.status,
      bodyStatus: (await readyFirst.json()).status,
    }
    const ready = await fetch(`${expressBase}/health/ready`)
    expressLive.ready = { status: ready.status, bodyStatus: (await ready.json()).status }
    const rmCheck = registerReadinessCheck({ name: 'db', check: () => false })
    const unready = await fetch(`${expressBase}/health/ready`)
    expressLive.unready = { status: unready.status, bodyStatus: (await unready.json()).status }
    rmCheck()

    const pre = await fetch(`${expressBase}/api/pre`)
    expressLive.preApi = { status: pre.status, body: await pre.json() }

    const rawWh = await fetch(`${expressBase}/webhooks/raw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"raw":"kept"}',
    })
    expressLive.rawWebhook = { status: rawWh.status, body: await rawWh.json() }

    const echo = await fetch(`${expressBase}/api/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"hello":"express"}',
    })
    expressLive.echo = { status: echo.status, body: await echo.json() }

    const badJson = await fetch(`${expressBase}/api/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken":',
    })
    expressLive.badJson = { status: badJson.status, body: await badJson.json() }

    const preflight = await fetch(`${expressBase}/api/echo`, {
      method: 'OPTIONS',
      headers: {
        origin: 'https://app.example.test',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    })
    expressLive.preflight = {
      status: preflight.status,
      allowOrigin: preflight.headers.get('access-control-allow-origin'),
      allowCreds: preflight.headers.get('access-control-allow-credentials'),
    }

    const unauth = await fetch(`${expressBase}/api/unauth`)
    expressLive.unauth = { status: unauth.status, text: await unauth.text() }

    const tagged = await fetch(`${expressBase}/api/tagged`)
    expressLive.tagged = { status: tagged.status, body: await tagged.json() }

    const boom = await fetch(`${expressBase}/api/boom`)
    expressLive.boom = { status: boom.status, body: await boom.json() }

    getLifecycleProvider().startDraining('SIGTERM')
    const draining = await fetch(`${expressBase}/health/ready`)
    expressLive.draining = { status: draining.status, bodyStatus: (await draining.json()).status }
  } finally {
    await new Promise((r) => capturedServer.close(r))
    resetRegistrationsForTests()
  }

  // --- 2. @molecule/api-server-default-hono ---
  reset()
  let honoMissingBondsError = null
  try {
    await createHonoServer({ mount: () => {} })
  } catch (e) {
    honoMissingBondsError = e.message
  }

  const honoCaptured = []
  setErrorTracker({
    init: () => {},
    captureException: (err, ctx) => {
      honoCaptured.push({
        source: ctx?.tags?.source,
        method: ctx?.request?.method,
        url: ctx?.request?.url,
      })
      return 'h1'
    },
    captureMessage: () => 'm1',
    setUser: () => {},
    setContext: () => {},
    setTag: () => {},
    setTags: () => {},
    setExtra: () => {},
    addBreadcrumb: () => {},
    withScope: (fn) => fn({}),
    startSpan: () => ({ end: () => {}, setAttribute: () => {}, setStatus: () => {} }),
    flush: async () => true,
    close: async () => true,
  })
  const honoApp = await createHonoServer({
    production: true,
    setup: () => {
      setBodyParser(honoBody.provider)
      setJsonParserFactory(honoBody.jsonParserFactory)
      setCookieParser(honoCookie.cookieParserFactory('a'.repeat(32)))
      setCookieParserFactory(honoCookie.cookieParserFactory)
      setCors(
        honoCors.corsFactory({
          origin: ['https://app.example.test'],
          credentials: true,
          exposedHeaders: 'authorization, set-authorization',
        }),
      )
      setCorsFactory(honoCors.corsFactory)
    },
    beforeBodyParser: (app) => {
      app.post('/webhooks/raw', async (c) => c.json({ raw: await c.req.text() }))
    },
    mount(router) {
      router.get('/items/:id', (req, res) => res.json({ id: req.params.id, tag: req.query.tag }))
      router.post('/echo', (req, res) =>
        res.status(201).json({ body: req.body, rawBody: req.rawBody ?? null }),
      )
      router.get('/empty', (_req, res) => res.status(204).end())
      router.get('/stream', (_req, res) => {
        res.setHeader('content-type', 'text/event-stream')
        res.write('data: first\n\n')
        res.write('data: second\n\n')
        res.end()
      })
      router.get('/unauthorized', (_req, _res, next) => next('Unauthorized.'))
      router.get('/tagged-503', (_req, _res, next) =>
        next(
          Object.assign(new Error('Stripe key missing'), {
            statusCode: 503,
            errorKey: 'config.notConfigured',
          }),
        ),
      )
      router.get('/boom', (_req, res, next) => {
        res.setHeader('authorization', 'Bearer secret')
        res.cookie('session', 'secret', { httpOnly: true })
        next(new Error('Sensitive failure'))
      })
      router.get('/bad-status', (_req, res) => {
        try {
          res.status(199)
        } catch (e) {
          res.json({ error: e.message })
        }
      })
    },
  })

  const honoRes = {}
  const hHealth = await honoApp.request('/health')
  honoRes.health = {
    status: hHealth.status,
    bodyStatus: (await hHealth.json()).status,
    xFrame: hHealth.headers.get('x-frame-options'),
    hsts: hHealth.headers.get('strict-transport-security'),
  }
  const hItem = await honoApp.request('/api/items/abc?tag=one&tag=two')
  honoRes.item = { status: hItem.status, body: await hItem.json() }
  const hHead = await honoApp.request('/api/items/abc?tag=one', { method: 'HEAD' })
  honoRes.head = {
    status: hHead.status,
    body: await hHead.text(),
    hasContentLength: hHead.headers.has('content-length'),
  }
  const hEcho = await honoApp.request('/api/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"hello":"hono"}',
  })
  honoRes.echo = { status: hEcho.status, body: await hEcho.json() }
  const hRaw = await honoApp.request('/webhooks/raw', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"raw":"preserved"}',
  })
  honoRes.raw = { status: hRaw.status, body: await hRaw.json() }
  const hEmpty = await honoApp.request('/api/empty')
  honoRes.empty = {
    status: hEmpty.status,
    text: await hEmpty.text(),
    contentType: hEmpty.headers.get('content-type'),
  }
  const hStream = await honoApp.request('/api/stream')
  honoRes.stream = {
    status: hStream.status,
    contentType: hStream.headers.get('content-type'),
    text: await hStream.text(),
  }
  const hPreflight = await honoApp.request('/api/echo', {
    method: 'OPTIONS',
    headers: {
      origin: 'https://app.example.test',
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'authorization,content-type',
    },
  })
  honoRes.preflight = {
    status: hPreflight.status,
    allowOrigin: hPreflight.headers.get('access-control-allow-origin'),
    allowCreds: hPreflight.headers.get('access-control-allow-credentials'),
  }
  const hDenied = await honoApp.request('/api/echo', {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.test', 'access-control-request-method': 'POST' },
  })
  honoRes.denied = { allowOrigin: hDenied.headers.get('access-control-allow-origin') }
  const hUnauth = await honoApp.request('/api/unauthorized')
  honoRes.unauth = { status: hUnauth.status, text: await hUnauth.text() }
  const hTagged = await honoApp.request('/api/tagged-503')
  honoRes.tagged = { status: hTagged.status, body: await hTagged.json() }
  const hBoom = await honoApp.request('/api/boom')
  honoRes.boom = {
    status: hBoom.status,
    text: await hBoom.text(),
    authHeader: hBoom.headers.get('authorization'),
    setCookie: hBoom.headers.getSetCookie(),
  }
  const hNotFound = await honoApp.request('/nope')
  honoRes.notFound = {
    status: hNotFound.status,
    text: await hNotFound.text(),
    xFrame: hNotFound.headers.get('x-frame-options'),
  }
  const hBadStatus = await honoApp.request('/api/bad-status')
  honoRes.badStatus = await hBadStatus.json()
  honoRes.captured = honoCaptured

  // --- 3. @molecule/api-bonds-default-hono ---
  reset()
  const honoBondErrors = {}
  try {
    setupHonoBonds({ env: {} })
  } catch (e) {
    honoBondErrors.missingJwt = e.message
  }
  try {
    setupHonoBonds({ env: { JWT_HMAC_SECRET: 'too-short' } })
  } catch (e) {
    honoBondErrors.shortJwt = e.message
  }
  try {
    setupHonoBonds({ pool: {}, env: { JWT_HMAC_SECRET: 'a'.repeat(32) } })
  } catch (e) {
    honoBondErrors.unpairedDb = e.message
  }
  const jwtSecret = 'a'.repeat(32)
  setupHonoBonds({
    env: {
      JWT_HMAC_SECRET: jwtSecret,
      SESSION_SECRET: 'session-secret-0123456789abcdef01',
      NODE_ENV: 'test',
      APP_ORIGIN: 'https://app.example.test',
    },
  })
  const signedTok = await sign({ userId: 'u1', deviceId: 'd1' })
  const verifiedClaims = await verify(signedTok)
  const honoBondsState = {
    errors: honoBondErrors,
    configVal: getConfig().get('APP_ORIGIN'),
    hasBody: hasBodyParser(),
    hasJsonFactory: Boolean(getJsonParserFactory()),
    hasUploadFactory: Boolean(getUploadParserFactory()),
    hasCookie: hasCookieParser(),
    hasCookieFactory: Boolean(getCookieParserFactory()),
    hasCors: hasCors(),
    hasCorsFactory: Boolean(getCorsFactory()),
    hasDevice: isBonded('device'),
    hasEmail: Boolean(getEmail()),
    hasPassword: Boolean(getPassword()),
    jwtRoundTrip: { userId: verifiedClaims.userId, deviceId: verifiedClaims.deviceId },
  }

  // --- 4. @molecule/api-bonds-default-express ---
  reset()
  const expressHandlersSpec = {}
  const makeMockRes = (locals = {}) => {
    const out = { status: 200, body: null, locals }
    return {
      out,
      res: {
        locals,
        statusCode: 200,
        status(code) {
          this.statusCode = code
          out.status = code
          return this
        },
        json(b) {
          out.body = b
          return this
        },
        on(_ev, cb) {
          this._finish = cb
        },
      },
    }
  }
  expressHandlersSpec.getUserIdNone = expressBonds.getUserId(makeMockRes({}).res)
  expressHandlersSpec.getUserIdSome = expressBonds.getUserId(
    makeMockRes({ session: { userId: 'u-9' } }).res,
  )
  const rUnauth = makeMockRes({})
  expressHandlersSpec.requireUserNone = {
    ret: expressBonds.requireUser(rUnauth.res),
    out: rUnauth.out,
  }
  const rAuth = makeMockRes({ session: { userId: 'u-9' } })
  expressHandlersSpec.requireUserSome = {
    ret: expressBonds.requireUser(rAuth.res),
    out: rAuth.out,
  }
  expressHandlersSpec.paramIdString = expressBonds.getParamId({ params: { id: 'abc' } })
  expressHandlersSpec.paramIdArray = expressBonds.getParamId({
    params: { id: ['first', 'second'] },
  })
  const rVal = makeMockRes({})
  expressBonds.validationError(rVal.res, [{ path: ['email'], message: 'Invalid' }])
  expressHandlersSpec.validationError = rVal.out
  const rInt = makeMockRes({})
  expressBonds.internalError(rInt.res, new Error('db down'))
  expressHandlersSpec.internalError = rInt.out
  const rAuthMw1 = makeMockRes({})
  let mw1Next = false
  expressBonds.requireAuth({}, rAuthMw1.res, () => {
    mw1Next = true
  })
  const rAuthMw2 = makeMockRes({ session: { userId: 'u-9' } })
  let mw2Next = false
  expressBonds.requireAuth({}, rAuthMw2.res, () => {
    mw2Next = true
  })
  expressHandlersSpec.requireAuth = {
    denied: { next: mw1Next, out: rAuthMw1.out },
    allowed: { next: mw2Next, out: rAuthMw2.out },
  }

  // Ownership checks against a mock DataStore
  const fakeRows = {
    1: { id: '1', owner_id: 'u-9', user_id: 'u-9', title: 'Mine' },
    2: { id: '2', owner_id: 'u-other', user_id: 'u-other', title: 'Theirs' },
  }
  setStore({
    findById: async (_t, id) => fakeRows[String(id)] ?? null,
    findOne: async () => null,
    findMany: async () => [],
    count: async () => 0,
    create: async () => ({ data: null, affected: 0 }),
    updateById: async () => ({ data: null, affected: 0 }),
    updateMany: async () => ({ data: null, affected: 0 }),
    deleteById: async () => ({ data: null, affected: 0 }),
    deleteMany: async () => ({ data: null, affected: 0 }),
  })
  expressHandlersSpec.ownership = {
    ownerOk: await expressBonds.requireOwnership('items', '1', 'u-9'),
    nonOwner: await expressBonds.requireOwnership('items', '2', 'u-9'),
    missing: await expressBonds.requireOwnership('items', '999', 'u-9'),
    userOwnerOk: await expressBonds.requireUserOwnership('notes', '1', 'u-9'),
    userNonOwner: await expressBonds.requireUserOwnership('notes', '2', 'u-9'),
  }
  expressHandlersSpec.schemas = {
    idOk: expressBonds.idParamSchema.safeParse({ id: 'abc' }).success,
    idEmpty: expressBonds.idParamSchema.safeParse({ id: '' }).success,
    uuidOk: expressBonds.uuidParamSchema.safeParse({ id: '123e4567-e89b-42d3-a456-426614174000' })
      .success,
    uuidBad: expressBonds.uuidParamSchema.safeParse({ id: 'not-a-uuid' }).success,
  }

  // Dev fallback check for setupEmailsMailgun
  delete process.env.MAILGUN_API_KEY
  delete process.env.MAILGUN_DOMAIN
  process.env.NODE_ENV = 'test'
  expressBonds.setupEmailsMailgun()
  const devEmail = get('email')
  const devMailResult = await devEmail.sendMail({
    from: 'a@test.com',
    to: 'b@test.com',
    subject: 'hi',
    text: 'body',
  })

  // Billing router test over live ephemeral Express app
  const tiers = [
    { key: 'free', name: 'Free', prices: [] },
    {
      key: 'pro',
      name: 'Pro',
      prices: [
        { stripePriceId: 'price_pro_mo', period: 'month', price: '$10' },
        { stripePriceId: 'price_pro_yr', period: 'year', price: '$100' },
      ],
    },
  ]
  const planKeys = { free: 'free', proMonthly: 'pro_monthly', proYearly: 'pro_yearly' }
  const billingApp = express()
  billingApp.use(express.json())
  billingApp.use((req, res, next) => {
    const uid = req.headers['x-test-user']
    if (uid) res.locals.session = { userId: String(uid) }
    next()
  })
  billingApp.use(
    '/billing',
    expressBonds.createBillingRouter({ getPricingTiers: () => tiers, planKeys }),
  )
  const billingServer = await new Promise((resolve) => {
    const s = billingApp.listen(0, '127.0.0.1', () => resolve(s))
  })
  const bBase = `http://127.0.0.1:${billingServer.address().port}/billing`
  const billingSpec = {}
  try {
    const tRes = await fetch(`${bBase}/tiers`)
    billingSpec.tiers = { status: tRes.status, body: await tRes.json() }

    const cUnauth = await fetch(`${bBase}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ priceId: 'price_pro_mo' }),
    })
    billingSpec.checkoutUnauth = { status: cUnauth.status, body: await cUnauth.json() }

    const cUnknown = await fetch(`${bBase}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'u-9' },
      body: JSON.stringify({ priceId: 'price_bogus' }),
    })
    billingSpec.checkoutUnknown = { status: cUnknown.status, body: await cUnknown.json() }

    unbond('payments', 'stripe')
    const cNoProv = await fetch(`${bBase}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'u-9' },
      body: JSON.stringify({ priceId: 'price_pro_mo' }),
    })
    billingSpec.checkoutNoProvider = { status: cNoProv.status, body: await cNoProv.json() }

    bond('payments', 'stripe', {
      updateSubscription: async ({ newProductId }) =>
        newProductId === 'price_pro_mo'
          ? { checkoutUrl: 'https://checkout.stripe.test/cs_123' }
          : { updated: true, subscription: { id: 'sub_1' } },
      cancelSubscription: async ({ userId }) => userId === 'u-9',
    })
    const cUrl = await fetch(`${bBase}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'u-9' },
      body: JSON.stringify({ priceId: 'price_pro_mo' }),
    })
    billingSpec.checkoutUrl = { status: cUrl.status, body: await cUrl.json() }

    const cUpd = await fetch(`${bBase}/checkout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': 'u-9' },
      body: JSON.stringify({ priceId: 'price_pro_yr' }),
    })
    billingSpec.checkoutUpdated = { status: cUpd.status, body: await cUpd.json() }

    const canOk = await fetch(`${bBase}/cancel`, {
      method: 'POST',
      headers: { 'x-test-user': 'u-9' },
    })
    billingSpec.cancelOk = { status: canOk.status, body: await canOk.json() }

    const canNone = await fetch(`${bBase}/cancel`, {
      method: 'POST',
      headers: { 'x-test-user': 'u-none' },
    })
    billingSpec.cancelNone = { status: canNone.status, body: await canNone.json() }
  } finally {
    await new Promise((r) => billingServer.close(r))
  }

  console.log(
    JSON.stringify({
      serverExpress: {
        classify: expressClassify,
        securityHeaders: secHeaders,
        errorMiddleware: errMwResults,
        captured: expressCaptured,
        bootOrder,
        hookCalled,
        live: expressLive,
      },
      serverHono: {
        missingBondsError: honoMissingBondsError,
        res: honoRes,
      },
      bondsHono: honoBondsState,
      bondsExpress: {
        handlers: expressHandlersSpec,
        devEmailCaptured:
          Array.isArray(devMailResult.accepted) && devMailResult.accepted[0] === 'b@test.com',
        billing: billingSpec,
      },
    }),
  )
} finally {
  process.chdir(prevCwd)
  rmSync(scratch, { recursive: true, force: true })
}
