import { readFileSync } from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const repoRoot = new URL('../../../', import.meta.url)
const apiRoot = new URL('packages/api/', repoRoot)
const publishedModules = new URL('./node_modules/', import.meta.url)

// Virtual cookie v2 shim + minimal NestJS decorator/HttpException shim so workspace TS
// `bonds-default-fastify`, `bonds-default-nestjs`, `server-default-fastify`, and
// `server-default-nestjs` source files execute directly in Node 26 without uninstalled framework packages.
const COOKIE_V2_URL = 'virtual:cookie-v2'
const NEST_COMMON_URL = 'virtual:nestjs-common'
const REFLECT_URL = 'virtual:reflect-metadata'

const COOKIE_V2_SOURCE = `
import cookie07 from ${JSON.stringify(new URL('cookie/index.js', publishedModules).href)};
function endIndex(str, min, len) { const idx = str.indexOf(';', min); return idx === -1 ? len : idx; }
function eqIndex(str, min, max) { const idx = str.indexOf('=', min); return idx < max ? idx : -1; }
function valueSlice(str, min, max) {
  let start = min, end = max;
  do { const c = str.charCodeAt(start); if (c !== 0x20 && c !== 0x09) break; } while (++start < end);
  while (end > start) { const c = str.charCodeAt(end - 1); if (c !== 0x20 && c !== 0x09) break; end--; }
  return str.slice(start, end);
}
function decode(str) { if (str.indexOf('%') === -1) return str; try { return decodeURIComponent(str); } catch { return str; } }
export function parseCookie(str, options) {
  const obj = Object.create(null);
  const len = str.length;
  if (len < 2) return obj;
  const dec = options?.decode || decode;
  let index = 0;
  do {
    const eqIdx = eqIndex(str, index, len);
    if (eqIdx === -1) break;
    const endIdx = endIndex(str, index, len);
    if (eqIdx > endIdx) { index = str.lastIndexOf(';', eqIdx - 1) + 1; continue; }
    const key = valueSlice(str, index, eqIdx);
    if (obj[key] === undefined) obj[key] = dec(valueSlice(str, eqIdx + 1, endIdx));
    index = endIdx + 1;
  } while (index < len);
  return obj;
}
export function stringifySetCookie(cookieObj, options) {
  const { name, value, ...opts } = cookieObj;
  return cookie07.serialize(name, value ?? '', { ...opts, encode: options?.encode });
}
export default { parseCookie, stringifySetCookie };
`

const NEST_COMMON_SOURCE = `
export class HttpException extends Error {
  constructor(response, status) {
    super(typeof response === 'string' ? response : 'Http Exception');
    this._response = response;
    this._status = status;
  }
  getStatus() { return this._status; }
  getResponse() { return this._response; }
}
export const Catch = () => () => {};
export const Global = () => () => {};
export const Injectable = () => () => {};
export const Module = () => () => {};
`

const WORKSPACE_MAP = {
  '@molecule/api-middleware-body-parser': new URL('middleware/body-parser/src/index.ts', apiRoot)
    .href,
  '@molecule/api-middleware-body-parser-fastify': new URL(
    'bonds/middleware/body-parser-fastify/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-body-parser-nestjs': new URL(
    'bonds/middleware/body-parser-nestjs/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cookie-parser-fastify': new URL(
    'bonds/middleware/cookie-parser-fastify/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cookie-parser-nestjs': new URL(
    'bonds/middleware/cookie-parser-nestjs/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cors-fastify': new URL(
    'bonds/middleware/cors-fastify/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cors-nestjs': new URL(
    'bonds/middleware/cors-nestjs/src/index.ts',
    apiRoot,
  ).href,
}

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === COOKIE_V2_URL ||
      (specifier === 'cookie' && context.parentURL?.startsWith(apiRoot.href))
    ) {
      return { url: COOKIE_V2_URL, shortCircuit: true }
    }
    if (specifier === NEST_COMMON_URL || specifier === '@nestjs/common') {
      return { url: NEST_COMMON_URL, shortCircuit: true }
    }
    if (specifier === REFLECT_URL || specifier === 'reflect-metadata') {
      return { url: REFLECT_URL, shortCircuit: true }
    }
    if (Object.hasOwn(WORKSPACE_MAP, specifier)) {
      return { url: WORKSPACE_MAP[specifier], shortCircuit: true }
    }
    if (context.parentURL?.startsWith(apiRoot.href)) {
      if (/^\.\.?\/.*\.js$/.test(specifier)) {
        return next(specifier.slice(0, -3) + '.ts', context)
      }
      if (
        !specifier.startsWith('.') &&
        !specifier.startsWith('/') &&
        !specifier.startsWith('node:')
      ) {
        return next(specifier, { ...context, parentURL: import.meta.url })
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === COOKIE_V2_URL)
      return { format: 'module', source: COOKIE_V2_SOURCE, shortCircuit: true }
    if (url === NEST_COMMON_URL)
      return { format: 'module', source: NEST_COMMON_SOURCE, shortCircuit: true }
    if (url === REFLECT_URL) return { format: 'module', source: 'export {}', shortCircuit: true }
    if (url.startsWith(apiRoot.href) && url.endsWith('.ts')) {
      const raw = readFileSync(fileURLToPath(url), 'utf8')
      const desugared = raw.replace(
        /constructor\((private readonly (\w+)(\??:[^)]+))\)\s*\{\}/g,
        'private readonly $2$3; constructor($2$3) { this.$2 = $2; }',
      )
      return {
        format: 'module',
        source: stripTypeScriptTypes(desugared, { mode: 'strip', sourceUrl: url }),
        shortCircuit: true,
      }
    }
    return next(url, context)
  },
})

try {
  process.env.LOG_LEVEL = 'silent'
  const { bond, isBonded, reset, unbond } = await import('@molecule/api-bond')
  const { getProvider: getConfig } = await import('@molecule/api-config')
  const { getTransport: getEmail } = await import('@molecule/api-emails')
  const { setProvider: setErrorTracker } = await import('@molecule/api-error-tracking')
  const { sign, verify } = await import('@molecule/api-jwt/session.js')
  const { hasBodyParser, getJsonParserFactory, getUploadParserFactory } =
    await import('@molecule/api-middleware-body-parser')
  const { hasCookieParser, getCookieParserFactory } =
    await import('@molecule/api-middleware-cookie-parser')
  const { hasCors, getCorsFactory } = await import('@molecule/api-middleware-cors')
  const { getProvider: getPassword } = await import('@molecule/api-password')

  const bondsFastify = await import(
    new URL('infrastructure/bonds-default-fastify/src/setup.ts', apiRoot).href
  )
  const bondsNest = await import(
    new URL('infrastructure/bonds-default-nestjs/src/setup.ts', apiRoot).href
  )
  const fastifyError = await import(
    new URL('infrastructure/server-default-fastify/src/error.ts', apiRoot).href
  )
  const fastifyLifecycle = await import(
    new URL('infrastructure/server-default-fastify/src/lifecycle.ts', apiRoot).href
  )
  const fastifyResponse = await import(
    new URL('infrastructure/server-default-fastify/src/response.ts', apiRoot).href
  )
  const fastifyRouter = await import(
    new URL('infrastructure/server-default-fastify/src/router.ts', apiRoot).href
  )
  const nestError = await import(
    new URL('infrastructure/server-default-nestjs/src/error.ts', apiRoot).href
  )
  const nestLifecycle = await import(
    new URL('infrastructure/server-default-nestjs/src/lifecycle.ts', apiRoot).href
  )
  const nestResponse = await import(
    new URL('infrastructure/server-default-nestjs/src/response.ts', apiRoot).href
  )
  const nestModule = await import(
    new URL('infrastructure/server-default-nestjs/src/module.ts', apiRoot).href
  )
  const nestFilter = await import(
    new URL('infrastructure/server-default-nestjs/src/exception-filter.ts', apiRoot).href
  )
  const { HttpException } = await import('@nestjs/common')

  async function exerciseDefaultBonds(setupFn) {
    reset()
    const errors = {}
    try {
      setupFn({ env: {} })
    } catch (e) {
      errors.missingJwt = e.message
    }
    try {
      setupFn({ env: { JWT_HMAC_SECRET: 'short' } })
    } catch (e) {
      errors.shortJwt = e.message
    }
    try {
      setupFn({ pool: {}, env: { JWT_HMAC_SECRET: 'a'.repeat(32) } })
    } catch (e) {
      errors.unpairedDb = e.message
    }
    setupFn({
      env: {
        JWT_HMAC_SECRET: 'a'.repeat(32),
        SESSION_SECRET: 'session-secret-0123456789abcdef01',
        NODE_ENV: 'test',
        APP_ORIGIN: 'https://app.example.test',
      },
    })
    const tok = await sign({ userId: 'u42', deviceId: 'd42' })
    const claims = await verify(tok)
    return {
      errors,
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
      jwtRoundTrip: { userId: claims.userId, deviceId: claims.deviceId },
    }
  }

  async function exerciseLifecycle(createProvider) {
    const lc = createProvider()
    const initReady = await lc.isReady()
    const initLive = await lc.isLive()
    lc.markReady()
    const afterMark = await lc.isReady()
    const rmCheck = lc.registerReadinessCheck({ name: 'db', check: () => false })
    const failedReady = await lc.isReady()
    rmCheck()
    const release = lc.beginRequest()
    const inFlight1 = lc.inFlightRequests()
    release()
    release() // idempotent
    const inFlight0 = lc.inFlightRequests()

    const order = []
    lc.registerDrainHook({ name: 'd2', order: 20, run: () => order.push('d2') })
    lc.registerDrainHook({ name: 'd1', order: 10, run: () => order.push('d1') })
    lc.registerShutdownHook({ name: 's2', order: 20, run: () => order.push('s2') })
    lc.registerShutdownHook({ name: 's1', order: 10, run: () => order.push('s1') })
    lc.startDraining('SIGTERM')
    const drainingReady = await lc.isReady()
    const drainingLive = await lc.isLive()
    const drainReports = await lc.runDrainHooks('SIGTERM')
    const shutdownReport = await lc.runShutdownHooks('SIGTERM')
    const stoppedLive = await lc.isLive()
    return {
      initState: initReady.state,
      initReady: initReady.ready,
      initLive: initLive.live,
      afterMarkReady: afterMark.ready,
      failedReady: failedReady.ready,
      inFlight: [inFlight1, inFlight0],
      drainingReady: {
        ready: drainingReady.ready,
        state: drainingReady.state,
        draining: drainingReady.draining,
      },
      drainingLive: drainingLive.live,
      drainCount: drainReports.length,
      shutdownState: shutdownReport.state,
      shutdownReason: shutdownReport.reason,
      stoppedLive: stoppedLive.live,
      order,
    }
  }

  function exerciseErrorSuite(errMod, ResClass, source) {
    reset()
    const captured = []
    setErrorTracker({
      init: () => {},
      captureException: (_err, ctx) => {
        captured.push({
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

    const classifyInputs = [
      { statusCode: 404, errorKey: 'user.notFound', message: 'Missing' },
      { statusCode: 503, errorKey: 'config.notConfigured' },
      { statusCode: 500, message: 'AWS error without errorKey' },
      { statusCode: 400, errorKey: '' },
      { statusCode: 200, errorKey: 'not.error' },
      { code: 'FST_ERR_CTP_INVALID_JSON_BODY' },
      { code: 'FST_ERR_CTP_BODY_TOO_LARGE' },
      { code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' },
      { type: 'entity.parse.failed' },
      { type: 'entity.too.large' },
      { type: 'encoding.unsupported' },
      new Error('plain'),
    ]
    const classified = classifyInputs.map((e) => errMod.classifyTaggedError(e))

    const sanitized = []
    for (const err of [
      'Unauthorized.',
      Object.assign(new Error('Stripe key missing'), {
        statusCode: 503,
        errorKey: 'config.notConfigured',
      }),
      new Error('Sensitive DB query failed'),
    ]) {
      const req = { method: 'GET', path: '/api/test', secret: 'a'.repeat(32) }
      const res = new ResClass(req)
      res.setHeader('authorization', 'Bearer leak')
      res.cookie('session', 'leak', { httpOnly: true })
      errMod.sendSanitizedError(err, req, res)
      sanitized.push({
        status: res.statusCode,
        contentType: res.getHeader('content-type') ?? null,
        authorization: res.getHeader('authorization') ?? null,
        setCookie: res.getHeader('set-cookie') ?? null,
        sent: res.sent,
      })
    }

    // Response validation check
    let badStatusMsg = null
    try {
      new ResClass({ secret: 'a'.repeat(32) }).status(199)
    } catch (e) {
      badStatusMsg = e.message
    }

    return { source, classified, sanitized, captured, badStatusMsg }
  }

  // Exercise Fastify router middleware chain + query parsing
  const fastifyChainOut = []
  {
    const req = {
      url: '/api/items/abc?tag=one&tag=two',
      method: 'GET',
      headers: {},
      params: { id: 'abc' },
      ip: '127.0.0.1',
      raw: { once: () => {} },
    }
    const flushed = {}
    const reply = {
      sent: false,
      headers: {},
      header(k, v) {
        this.headers[k.toLowerCase()] = v
      },
      hasHeader(k) {
        return Object.hasOwn(this.headers, k.toLowerCase())
      },
      getHeader(k) {
        return this.headers[k.toLowerCase()]
      },
      code(c) {
        flushed.status = c
        return this
      },
      send(b) {
        flushed.body = b
        this.sent = true
      },
    }
    const ex = fastifyRouter.exchangeFor(req, reply)
    await fastifyRouter.runMiddlewareChain(
      [
        (_r, res, next) => {
          res.locals.step = 'mw1'
          next()
        },
        (r, res) => {
          res.status(200).json({ id: r.params.id, tag: r.query.tag, step: res.locals.step })
        },
      ],
      ex,
      reply,
    )
    fastifyChainOut.push({ status: flushed.status, body: JSON.parse(flushed.body) })
  }

  // Exercise NestJS MoleculeModule + MoleculeExceptionFilter
  reset()
  bond('greeting', { label: 'hello-di' })
  bond('payments', 'stripe', { mode: 'live' })
  const bondService = new nestModule.MoleculeBondService()
  const rootMod = nestModule.MoleculeModule.forRoot({
    bonds: [
      'greeting',
      { category: 'payments', name: 'stripe' },
      { category: 'missing', optional: true },
    ],
  })
  const featMod = nestModule.MoleculeModule.forFeature(['greeting'])
  const providerByToken = Object.fromEntries(
    rootMod.providers
      .filter((p) => p && typeof p === 'object' && 'useFactory' in p)
      .map((p) => [p.provide, p.useFactory()]),
  )
  const serviceChecks = {
    isBonded: bondService.isBonded('greeting'),
    getNamed: bondService.get('payments', 'stripe'),
  }

  const filterCases = []
  const filter = new nestFilter.MoleculeExceptionFilter()
  for (const exc of [
    new HttpException('Bad input', 400),
    new HttpException(
      { statusCode: 503, errorKey: 'config.notConfigured', message: 'Missing key' },
      503,
    ),
    new HttpException('Internal leak', 500),
  ]) {
    const req = {
      originalUrl: '/nest/test',
      url: '/nest/test',
      method: 'GET',
      headers: {},
      params: {},
      ip: '127.0.0.1',
      once: () => {},
    }
    const capturedRes = { status: 200, headers: {}, body: null }
    const expressRes = {
      headersSent: false,
      writableEnded: false,
      once: () => {},
      removeHeader(k) {
        delete capturedRes.headers[k.toLowerCase()]
      },
      hasHeader(k) {
        return Object.hasOwn(capturedRes.headers, k.toLowerCase())
      },
      getHeader(k) {
        return capturedRes.headers[k.toLowerCase()]
      },
      setHeader(k, v) {
        capturedRes.headers[k.toLowerCase()] = v
      },
      status(c) {
        capturedRes.status = c
        return this
      },
      end(b) {
        capturedRes.body = b ?? ''
        this.headersSent = true
        this.writableEnded = true
      },
    }
    filter.catch(exc, {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => req, getResponse: () => expressRes }),
    })
    filterCases.push({ status: capturedRes.status, body: JSON.parse(capturedRes.body) })
  }
  unbond('greeting')
  unbond('payments', 'stripe')

  console.log(
    JSON.stringify({
      bondsFastify: await exerciseDefaultBonds(bondsFastify.setupDefaultBonds),
      bondsNestjs: await exerciseDefaultBonds(bondsNest.setupDefaultBonds),
      serverFastify: {
        error: exerciseErrorSuite(fastifyError, fastifyResponse.ResourceResponse, 'fastify'),
        lifecycle: await exerciseLifecycle(fastifyLifecycle.createFastifyLifecycleProvider),
        chain: fastifyChainOut,
      },
      serverNestjs: {
        error: exerciseErrorSuite(nestError, nestResponse.ResourceResponse, 'nestjs'),
        lifecycle: await exerciseLifecycle(nestLifecycle.createNestLifecycleProvider),
        module: {
          tokenSingleton: nestModule.moleculeBondToken('greeting'),
          tokenNamed: nestModule.moleculeBondToken('payments', 'stripe'),
          resolved: providerByToken,
          featureExports: featMod.exports,
          serviceChecks,
        },
        exceptionFilter: filterCases,
      },
    }),
  )
} finally {
  hooks.deregister()
}
