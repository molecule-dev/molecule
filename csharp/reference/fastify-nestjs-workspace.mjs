import { text as readStdin } from 'node:stream/consumers'
import { readFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { reset as resetBonds, isBonded, bond } from '@molecule/api-bond'
const silentLogger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }

const honoCookieRequire = createRequire(
  import.meta.resolve('@molecule/api-middleware-cookie-parser-hono'),
)
const cookie2Url = pathToFileURL(honoCookieRequire.resolve('cookie')).href

function source(path, local = {}) {
  const ts = readFileSync(new URL('../../packages/api/' + path, import.meta.url), 'utf8')
  const js = stripTypeScriptTypes(ts)
    .replace(/(?:^|\n)[ \t]*\/\*\*[\s\S]*?\*\//g, '\n')
    .replace(
      /from '([^']+)'/g,
      (_, name) => "from '" + (local[name] ?? import.meta.resolve(name)) + "'",
    )
  return 'data:text/javascript;base64,' + Buffer.from(js).toString('base64')
}

const emptyMod = 'data:text/javascript;base64,' + Buffer.from('export {};').toString('base64')

const bodyParserCoreUrl = source('middleware/body-parser/src/index.ts', {
  './browser-guard.js': source('middleware/body-parser/src/browser-guard.ts'),
  './parser.js': source('middleware/body-parser/src/parser.ts'),
  './upload-parser.js': source('middleware/body-parser/src/upload-parser.ts', {
    './parser.js': emptyMod,
  }),
})

const fastifyBodyMod = await import(
  source('bonds/middleware/body-parser-fastify/src/provider.ts', {
    '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
  })
)
const nestBodyMod = await import(
  source('bonds/middleware/body-parser-nestjs/src/provider.ts', {
    '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
  })
)

const fastifyCookieSerUrl = source('bonds/middleware/cookie-parser-fastify/src/serialize.ts', {
  cookie: cookie2Url,
})
const fastifyCookieMod = await import(
  source('bonds/middleware/cookie-parser-fastify/src/provider.ts', {
    cookie: cookie2Url,
    './serialize.js': fastifyCookieSerUrl,
  })
)
const fastifyCookieSer = await import(fastifyCookieSerUrl)

const nestCookieSerUrl = source('bonds/middleware/cookie-parser-nestjs/src/serialize.ts', {
  cookie: cookie2Url,
})
const nestCookieMod = await import(
  source('bonds/middleware/cookie-parser-nestjs/src/provider.ts', {
    cookie: cookie2Url,
    './serialize.js': nestCookieSerUrl,
  })
)
const nestCookieSer = await import(nestCookieSerUrl)

const fastifyCorsMod = await import(source('bonds/middleware/cors-fastify/src/provider.ts'))
const nestCorsMod = await import(source('bonds/middleware/cors-nestjs/src/provider.ts'))

const fastifySetupMod = await import(
  source('infrastructure/bonds-default-fastify/src/setup.ts', {
    '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
    '@molecule/api-middleware-body-parser-fastify': source(
      'bonds/middleware/body-parser-fastify/src/index.ts',
      {
        './provider.js': source('bonds/middleware/body-parser-fastify/src/provider.ts', {
          '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
        }),
        './types.js': emptyMod,
        './upload-parser.js': source('bonds/middleware/body-parser-fastify/src/upload-parser.ts', {
          './types.js': emptyMod,
          '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
        }),
      },
    ),
    '@molecule/api-middleware-cookie-parser-fastify': source(
      'bonds/middleware/cookie-parser-fastify/src/provider.ts',
      {
        cookie: cookie2Url,
        './serialize.js': fastifyCookieSerUrl,
      },
    ),
    '@molecule/api-middleware-cors-fastify': source(
      'bonds/middleware/cors-fastify/src/provider.ts',
    ),
  })
)

const nestSetupMod = await import(
  source('infrastructure/bonds-default-nestjs/src/setup.ts', {
    '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
    '@molecule/api-middleware-body-parser-nestjs': source(
      'bonds/middleware/body-parser-nestjs/src/index.ts',
      {
        './provider.js': source('bonds/middleware/body-parser-nestjs/src/provider.ts', {
          '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
        }),
        './types.js': emptyMod,
        './upload-parser.js': source('bonds/middleware/body-parser-nestjs/src/upload-parser.ts', {
          './types.js': emptyMod,
          '@molecule/api-middleware-body-parser': bodyParserCoreUrl,
        }),
      },
    ),
    '@molecule/api-middleware-cookie-parser-nestjs': source(
      'bonds/middleware/cookie-parser-nestjs/src/provider.ts',
      {
        cookie: cookie2Url,
        './serialize.js': nestCookieSerUrl,
      },
    ),
    '@molecule/api-middleware-cors-nestjs': source('bonds/middleware/cors-nestjs/src/provider.ts'),
  })
)

const fastifyErrMod = await import(source('infrastructure/server-default-fastify/src/error.ts'))
const nestErrMod = await import(source('infrastructure/server-default-nestjs/src/error.ts'))

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

async function runBodyCase(mod) {
  async function invoke(middleware, { contentType, body, contentLength }) {
    const req = {
      headers: {
        ...(contentType ? { 'content-type': contentType } : {}),
        ...(contentLength !== undefined ? { 'content-length': String(contentLength) } : {}),
      },
      raw: Readable.from(body === undefined ? [] : [Buffer.from(body)]),
    }
    const res = {
      statusCode: 200,
      payload: null,
      status(c) {
        this.statusCode = c
        return this
      },
      send(p) {
        this.payload = p
      },
    }
    let nextErr = null
    await new Promise((resolve) => {
      Promise.resolve(
        middleware(req, res, (err) => {
          nextErr = err ?? null
          resolve()
        }),
      ).catch((e) => {
        nextErr = e
        resolve()
      })
      setTimeout(resolve, 50)
    })
    return {
      body: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body,
      rawBody: req.rawBody ?? null,
      error: nextErr
        ? {
            statusCode: nextErr.statusCode ?? null,
            errorKey: nextErr.errorKey ?? null,
            message: nextErr.message,
          }
        : null,
      resStatus: res.statusCode,
      resPayload: res.payload,
    }
  }
  return {
    jsonOk: await invoke(mod.provider, { contentType: 'application/json', body: '{"a":1}' }),
    formOk: await invoke(mod.provider, {
      contentType: 'application/x-www-form-urlencoded',
      body: 'name=ada&count=3',
    }),
    multipartSkip: await invoke(mod.provider, {
      contentType: 'multipart/form-data; boundary=x',
      body: '--x--',
    }),
    nonStrictPrimitive: await invoke(mod.jsonParserFactory({ strict: false }), {
      contentType: 'application/json',
      body: '"hello"',
    }),
    strictPrimitive: await invoke(mod.jsonParserFactory({ strict: true }), {
      contentType: 'application/json',
      body: '"hello"',
    }),
    tooLarge: await invoke(mod.jsonParserFactory({ limit: '5b' }), {
      contentType: 'application/json',
      body: '{"long":"value"}',
    }),
    rawOk: await invoke(mod.rawParserFactory({ type: 'application/octet-stream', limit: '64b' }), {
      contentType: 'application/octet-stream',
      body: 'webhook-bytes',
    }),
    rawTooLarge: await invoke(
      mod.rawParserFactory({ type: 'application/octet-stream', limit: '4b' }),
      { contentType: 'application/octet-stream', body: 'toolong' },
    ),
  }
}

function runCookieCase(mod, ser) {
  let emptySecretErr = null
  try {
    mod.cookieParserFactory('')
  } catch (e) {
    emptySecretErr = e.message
  }
  const signed = ser.signCookie('user-1', 'secret-a')
  const req = {
    headers: {
      cookie: `plain=hi; obj=j%3A%7B%22n%22%3A2%7D; sess=${encodeURIComponent(signed)}; bad=s%3Atampered.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`,
    },
  }
  mod.cookieParserFactory('secret-a')(req, {}, () => {})
  const serialized = ser.serializeCookie(
    'sid',
    'val',
    { httpOnly: true, secure: true, sameSite: 'lax', signed: true },
    'secret-a',
  )
  return {
    emptySecretErr,
    signed,
    cookies: { ...req.cookies },
    signedCookies: { ...req.signedCookies },
    serialized,
  }
}

async function runCorsCase(mod) {
  let wildcardCredsErr = null
  try {
    mod.corsFactory({ origin: '*', credentials: true })
  } catch (e) {
    wildcardCredsErr = e.message
  }
  const mw = mod.corsFactory({
    origin: ['https://app.example.com'],
    credentials: true,
    exposedHeaders: ['X-Total'],
  })
  const headers = {}
  let statusCode = 200
  const res = {
    status(c) {
      statusCode = c
      return this
    },
    setHeader(k, v) {
      headers[k.toLowerCase()] = v
    },
    getHeader(k) {
      return headers[k.toLowerCase()]
    },
    end() {},
  }
  await mw(
    {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example.com', 'access-control-request-method': 'POST' },
    },
    res,
    () => {},
  )
  return {
    wildcardCredsErr,
    preflightStatus: statusCode,
    allowOrigin: headers['access-control-allow-origin'] ?? null,
    allowCredentials: headers['access-control-allow-credentials'] ?? null,
    exposeHeaders: headers['access-control-expose-headers'] ?? null,
  }
}

function runBondsCase(mod) {
  resetBonds()
  const testJwtSecret = Array.from({ length: 16 }, (_, i) => i.toString(16))
    .join('')
    .repeat(2)
  const errors = {}
  try {
    mod.setupDefaultBonds({ pool: {}, env: { JWT_HMAC_SECRET: testJwtSecret } })
  } catch (e) {
    errors.mismatchedDb = e.message
  }
  try {
    mod.setupDefaultBonds({ env: {} })
  } catch (e) {
    errors.missingSecret = e.message
  }
  mod.setupDefaultBonds({
    env: { JWT_HMAC_SECRET: testJwtSecret, APP_ORIGIN: 'https://app.example.com' },
  })
  return {
    errors,
    bonded: {
      config: isBonded('config'),
      password: isBonded('password'),
      rateLimit: isBonded('rate-limit'),
      email: isBonded('email'),
      device: isBonded('device'),
      bodyParser: isBonded('middleware:body-parser'),
      cookieParser: isBonded('middleware:cookie-parser'),
      cors: isBonded('middleware:cors'),
    },
  }
}

function runServerErrorCase(mod) {
  bond('logger', silentLogger)
  const tagged = mod.classifyTaggedError({
    statusCode: 503,
    errorKey: 'config.notConfigured',
    message: 'Set key',
  })
  const untagged = mod.classifyTaggedError({ statusCode: 500, message: 'boom' })
  const parseErr = mod.classifyTaggedError({ type: 'entity.parse.failed' })
  const fastifyTooLarge = mod.classifyTaggedError({ code: 'FST_ERR_CTP_BODY_TOO_LARGE' })
  const makeResp = () => {
    const hdrs = { authorization: 'Bearer leak', 'set-cookie': 's=1' }
    return {
      sent: false,
      statusCode: 200,
      body: null,
      headers: hdrs,
      clearedCookies: false,
      removeHeader(k) {
        delete hdrs[k.toLowerCase()]
      },
      setHeader(k, v) {
        hdrs[k.toLowerCase()] = v
      },
      clearCookies() {
        this.clearedCookies = true
      },
      status(c) {
        this.statusCode = c
        return this
      },
      json(b) {
        this.body = b
        this.sent = true
        return this
      },
      send(b) {
        this.body = b
        this.sent = true
        return this
      },
    }
  }
  const rUnauth = makeResp()
  mod.sendSanitizedError('Unauthorized', { method: 'GET', path: '/api/me' }, rUnauth)
  const rTagged = makeResp()
  mod.sendSanitizedError(
    { statusCode: 503, errorKey: 'config.notConfigured', message: 'Set key' },
    { method: 'POST', path: '/api/pay' },
    rTagged,
  )
  const rInternal = makeResp()
  mod.sendSanitizedError(
    new Error('sensitive stack detail'),
    { method: 'GET', path: '/api/fail' },
    rInternal,
  )
  return {
    tagged,
    untagged,
    parseErr,
    fastifyTooLarge,
    unauth: {
      status: rUnauth.statusCode,
      body: rUnauth.body,
      strippedAuth: !('authorization' in rUnauth.headers),
    },
    taggedResp: { status: rTagged.statusCode, body: rTagged.body },
    internal: {
      status: rInternal.statusCode,
      body: rInternal.body,
      strippedAuth: !('authorization' in rInternal.headers),
      clearedCookies: rInternal.clearedCookies,
    },
  }
}

if (input.mode === 'body-fastify') console.log(JSON.stringify(await runBodyCase(fastifyBodyMod)))
else if (input.mode === 'body-nestjs') console.log(JSON.stringify(await runBodyCase(nestBodyMod)))
else if (input.mode === 'cookie-fastify')
  console.log(JSON.stringify(runCookieCase(fastifyCookieMod, fastifyCookieSer)))
else if (input.mode === 'cookie-nestjs')
  console.log(JSON.stringify(runCookieCase(nestCookieMod, nestCookieSer)))
else if (input.mode === 'cors-fastify')
  console.log(JSON.stringify(await runCorsCase(fastifyCorsMod)))
else if (input.mode === 'cors-nestjs') console.log(JSON.stringify(await runCorsCase(nestCorsMod)))
else if (input.mode === 'bonds-fastify') console.log(JSON.stringify(runBondsCase(fastifySetupMod)))
else if (input.mode === 'bonds-nestjs') console.log(JSON.stringify(runBondsCase(nestSetupMod)))
else if (input.mode === 'server-fastify')
  console.log(JSON.stringify(runServerErrorCase(fastifyErrMod)))
else if (input.mode === 'server-nestjs') console.log(JSON.stringify(runServerErrorCase(nestErrMod)))
