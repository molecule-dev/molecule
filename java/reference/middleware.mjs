import * as cors from '@molecule/api-middleware-cors'
import * as body from '@molecule/api-middleware-body-parser'
import * as cookie from '@molecule/api-middleware-cookie-parser'
import { createAnalyticsMiddleware } from '@molecule/api-middleware-analytics'
import { createRequestLoggingMiddleware } from '@molecule/api-middleware-request-logging'
import { bond, get } from '@molecule/api-bond'
import { strict as assert } from 'node:assert'
const probes = [
  'https://localhost',
  'https://localhost:3000',
  'http://127.0.0.1:99',
  'https://localhost.evil',
  'http://localhost/path',
  'https://example.test',
  'https://test:8443',
  'custom://-',
  'capacitor://localhost',
  'https://app.test',
  'https://[::1]:4500',
]
const envs = [
  {},
  { NODE_ENV: 'development' },
  { NODE_ENV: 'test', APP_URL_SCHEME: 'custom' },
  {
    NODE_ENV: 'production',
    APP_ORIGIN: 'https://EXAMPLE.test:443/foo, https://test:8443/x?id=17, ,capacitor://localhost',
    APP_URL: 'https://[::1]:4500/foo',
    SITE_ORIGIN: 'https://example.test',
    CORS_ORIGIN: 'custom://-',
  },
  { CAPACITOR_ANDROID: 'true', CAPACITOR_ANDROID_HOSTNAME: 'app.test' },
  { CAPACITOR_ANDROID: '1', CAPACITOR_ANDROID_HOSTNAME: 'bad/path' },
]
const origins = envs.map((env) => {
  const o = cors.createDefaultCorsOptions(env)
  return [
    o.credentials,
    o.exposedHeaders,
    o.origin.filter((s) => typeof s === 'string'),
    probes.map((p) => o.origin.some((s) => (typeof s === 'string' ? p === s : s.test(p)))),
  ]
})
const bindings = []
for (const [api, key, name, method, factory, creator] of [
  [cors, 'cors', 'Cors', 'cors', 'Cors', 'createCorsMiddleware'],
  [
    cookie,
    'cookie-parser',
    'CookieParser',
    'cookieParser',
    'CookieParser',
    'createCookieParserMiddleware',
  ],
  [body, 'body-parser', 'BodyParser', 'bodyParser', 'JsonParser', 'createJsonParser'],
]) {
  const req = {},
    res = {},
    options = {},
    secrets = ['a', 'b'],
    next = () => bindings.push('next')
  const args = api === cookie ? [secrets, options] : [options]
  bindings.push(api['has' + name](), api['get' + factory + 'Factory']() === null)
  for (const fn of [api['get' + name], () => api[creator](...args)])
    try {
      fn()
    } catch (e) {
      bindings.push(e.message)
    }
  const parser = (a, b, c) => {
    bindings.push(a === req, b === res, c === next)
    c()
  }
  const make = (...input) => {
    assert.deepEqual(input, args)
    return parser
  }
  api['set' + name](parser)
  api['set' + factory + 'Factory'](make)
  assert.equal(get('middleware:' + key), parser)
  bindings.push(
    api['has' + name](),
    api['get' + name]() === parser,
    api['get' + factory + 'Factory']() === make,
    api[creator](...args) === parser,
  )
  api[method](req, res, next)
}
const req = {}
const uploads = [
  body.DEFAULT_MAX_FILE_BYTES,
  body.DEFAULT_MAX_FIELDS,
  body.DEFAULT_MAX_FIELD_BYTES,
  body.getUploadParserFactory() === null,
]
const parser = body.createUploadParser({ field: 'docs' })
const next = (e) => uploads.push(e?.message ?? 'ok')
parser(req, {}, next)
body.setUploadParserFactory((options) => {
  uploads.push(options.field)
  return (req, res, next) => next()
})
parser(req, {}, next)
body.setUploadParserFactory(() => {
  throw Error('rebuilt')
})
parser(req, {}, next)
for (const [field, id] of [
  ['a', '1'],
  ['b', '2'],
  ['a', '3'],
])
  body.setParsedUploads(req, field, [{ id }])
for (const field of ['a', 'missing', undefined])
  uploads.push(body.getParsedUploads(req, field).map((f) => f.id))
const logs = [],
  events = []
bond(
  'logger',
  Object.fromEntries(
    ['info', 'warn', 'error', 'debug'].map((level) => [
      level,
      (...args) => logs.push([level, ...args]),
    ]),
  ),
)
bond('analytics', { track: async (e) => events.push(e) })
let now = 0
Date.now = () => now
for (const [path, status] of [
  ['/health', 200],
  ['/ok', 204],
  ['/bad', 404],
  ['/down', 503],
  ['', 0],
]) {
  const req = { path, url: '/fallback', method: path ? 'POST' : undefined }
  const listeners = []
  const res = {
    statusCode: status,
    on(k, f) {
      assert.equal(k, 'finish')
      listeners.push(f)
    },
  }
  let count = 0
  const next = () => count++
  createRequestLoggingMiddleware({
    baseFields: { service: 'demo' },
    resolveFields() {
      if (status === 404) throw Error('missing')
      return { service: 'api' }
    },
  })(req, res, next)
  createAnalyticsMiddleware()(req, res, next)
  assert.equal(count, 2)
  now += 17
  for (const callback of listeners) callback()
}
console.log(
  JSON.stringify({
    envs,
    probes,
    origins,
    capacitor: cors.CAPACITOR_ORIGINS,
    bindings,
    uploads,
    logs,
    events,
  }),
)
