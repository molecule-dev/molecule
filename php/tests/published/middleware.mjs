import { bond } from '@molecule/api-bond'
import { createAnalyticsMiddleware } from '@molecule/api-middleware-analytics'
import { createRequestLoggingMiddleware } from '@molecule/api-middleware-request-logging'
import * as body from '@molecule/api-middleware-body-parser'
import * as cookies from '@molecule/api-middleware-cookie-parser'
import * as cors from '@molecule/api-middleware-cors'
const results = {}
for (const [name, api, get, has, create, register, setFactory, args] of [
  [
    'BodyParser',
    body,
    'getBodyParser',
    'hasBodyParser',
    'createJsonParser',
    'setBodyParser',
    'setJsonParserFactory',
    [{ strict: true, limit: '12kb' }],
  ],
  [
    'CookieParser',
    cookies,
    'getCookieParser',
    'hasCookieParser',
    'createCookieParserMiddleware',
    'setCookieParser',
    'setCookieParserFactory',
    [['current', 'previous'], {}],
  ],
  [
    'Cors',
    cors,
    'getCors',
    'hasCors',
    'createCorsMiddleware',
    'setCors',
    'setCorsFactory',
    [{ credentials: true }],
  ],
]) {
  const result = [api[has]()]
  for (const fn of [get, create])
    try {
      api[fn](...args)
    } catch (e) {
      result.push(e.message)
    }
  const middleware = (req, res, next) => next()
  api[register](middleware)
  api[setFactory]((...params) => {
    result.push(params)
    return middleware
  })
  result.push(api[has](), api[get]() === middleware)
  result.push(api[create](...args) === middleware)
  results[name] = result
}
const req = {}
body.setParsedUploads(req, 'image', [{ id: 'one' }])
body.setParsedUploads(req, 'file', [{ id: 'two' }])
const uploads = []
const parser = body.createUploadParser({ field: 'image' })
parser(req, {}, (e) => uploads.push(e.message))
body.setUploadParserFactory((options) => {
  uploads.push(options.field)
  return (req, res, next) => next()
})
for (let n = 0; n < 2; n++) parser(req, {}, () => uploads.push('next'))
results.uploads = [
  uploads,
  body.getParsedUploads(req),
  body.getParsedUploads(req, 'file'),
  body.getParsedUploads(null),
  body.DEFAULT_MAX_FILE_BYTES,
  body.DEFAULT_MAX_FIELDS,
  body.DEFAULT_MAX_FIELD_BYTES,
]
results.origins = []
for (const env of [
  {},
  {
    NODE_ENV: 'development',
    APP_ORIGIN: 'https://APP.example.test:443/login, http://localhost:3000',
    SITE_ORIGIN: 'https://app.example.test',
    APP_URL_SCHEME: 'sample',
  },
  {
    CAPACITOR_ANDROID: 'true',
    CAPACITOR_ANDROID_HOSTNAME: 'android.test',
    CORS_ORIGIN: 'https://api.example.test:9443/, capacitor://localhost',
  },
  {
    CAPACITOR_ANDROID: '1',
    CAPACITOR_ANDROID_HOSTNAME: 'bad/host',
    APP_URL: 'https://a.example.test/path',
  },
]) {
  const options = cors.createDefaultCorsOptions(env)
  const probes = [
    'http://localhost:5173',
    'http://127.0.0.1',
    'http://localhost.example.test',
    'https://localhost',
    'https://app.example.test',
    'capacitor://localhost',
    'sample://-',
  ]
  results.origins.push({
    env,
    options: { ...options, origin: options.origin.filter((o) => typeof o === 'string') },
    probes: probes.map((p) => [
      p,
      options.origin.some((o) => (typeof o === 'string' ? o === p : o.test(p))),
    ]),
  })
}
const analytics = [],
  logs = []
bond('analytics', { track: async (e) => analytics.push(e) })
bond(
  'logger',
  Object.fromEntries(
    ['trace', 'debug', 'info', 'warn', 'error'].map((level) => [
      level,
      (...args) => logs.push([level, ...args]),
    ]),
  ),
)
let now = 1000
Date.now = () => now
for (const [path, statusCode] of [
  ['/health', 200],
  ['/orders', 201],
  ['/missing', 404],
  ['/unavailable', 503],
]) {
  const listeners = []
  const res = {
    statusCode,
    on: (event, listener) => {
      if (event === 'finish') listeners.push(listener)
    },
  }
  for (const fn of [
    createAnalyticsMiddleware(),
    createRequestLoggingMiddleware({
      baseFields: { service: 'tests' },
      resolveFields: () => {
        if (statusCode === 503) throw Error('offline')
        return { source: 'test' }
      },
    }),
  ])
    fn({ method: 'GET', path }, res, () => {})
  now += 17
  listeners.forEach((fn) => fn())
}
results.analytics = analytics
results.logs = logs
console.log(JSON.stringify(results))
