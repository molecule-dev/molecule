import * as cors from '@molecule/api-middleware-cors'
import { corsFactory } from '@molecule/api-middleware-cors-express'
import * as body from '@molecule/api-middleware-body-parser'
import * as cookie from '@molecule/api-middleware-cookie-parser'
const error = (fn) => {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Expected unconfigured middleware')
}
const cases = []
for (const env of [
  {},
  { NODE_ENV: 'development' },
  {
    CAPACITOR_ANDROID: 'true',
    CAPACITOR_ANDROID_HOSTNAME: 'custom.app',
    APP_URL_SCHEME: 'desktop',
  },
  {
    APP_URL: 'https://APP.Example:443/path',
    SITE_ORIGIN: ' https://www.example, http://localhost:5173 ',
    CORS_ORIGIN: 'https://app.example',
  },
  { CAPACITOR_ANDROID: '1', CAPACITOR_ANDROID_HOSTNAME: 'not/valid' },
]) {
  const opts = cors.createDefaultCorsOptions(env)
  const origins = opts.origin.map((o) => (typeof o === 'string' ? o : 'local'))
  for (const origin of [
    'http://localhost:5173',
    'https://app.example',
    'capacitor://localhost',
    'https://localhost',
    'https://custom.app',
    'desktop://-',
    'https://outside.test',
  ]) {
    for (const method of ['GET', 'OPTIONS']) {
      const headers = {}
      const res = {
        setHeader: (k, v) => (headers[k.toLowerCase()] = v),
        getHeader: (k) => headers[k.toLowerCase()],
        end() {},
      }
      corsFactory(opts)(
        {
          method,
          headers: { origin, 'access-control-request-headers': 'Content-Type, Authorization' },
        },
        res,
        () => {},
      )
      cases.push({ env, origins, origin, method, headers, status: res.statusCode ?? null })
    }
  }
}
const missing = [
  cors.getCors,
  () => cors.createCorsMiddleware({}),
  body.getBodyParser,
  () => body.createJsonParser(),
  cookie.getCookieParser,
  () => cookie.createCookieParserMiddleware(),
].map(error)
const values = []
const plug =
  (...args) =>
  (req, res, next) => {
    values.push(args)
    next()
  }
for (const [set, get, has, run, setFactory, create, args] of [
  [
    cors.setCors,
    cors.getCors,
    cors.hasCors,
    cors.cors,
    cors.setCorsFactory,
    cors.createCorsMiddleware,
    [{ origin: true }],
  ],
  [
    body.setBodyParser,
    body.getBodyParser,
    body.hasBodyParser,
    body.bodyParser,
    body.setJsonParserFactory,
    body.createJsonParser,
    [{ strict: false }],
  ],
  [
    cookie.setCookieParser,
    cookie.getCookieParser,
    cookie.hasCookieParser,
    cookie.cookieParser,
    cookie.setCookieParserFactory,
    cookie.createCookieParserMiddleware,
    [['test', 'previous'], {}],
  ],
]) {
  const middleware = plug('default')
  set(middleware)
  values.push(has(), get() === middleware)
  run({}, {}, () => {})
  setFactory(plug)
  create(...args)({}, {}, () => {})
}
const parser = body.createUploadParser({ field: 'files' })
let refusal
parser({}, {}, (e) => (refusal = e.message))
let created = 0
body.setUploadParserFactory((opts) => {
  created++
  return plug(opts)
})
parser({}, {}, () => {})
parser({}, {}, () => {})
const req = {}
body.setParsedUploads(req, 'images', [{ id: 'one' }])
body.setParsedUploads(req, 'texts', [{ id: 'two' }])
body.setParsedUploads(req, 'images', [{ id: 'three' }])
const uploads = [
  body.getParsedUploads(req),
  body.getParsedUploads(req, 'images'),
  body.getParsedUploads(req, 'missing'),
]
const limits = {
  maxFileBytes: body.DEFAULT_MAX_FILE_BYTES,
  maxFieldBytes: body.DEFAULT_MAX_FIELD_BYTES,
  maxFields: body.DEFAULT_MAX_FIELDS,
}
console.log(
  JSON.stringify({
    cases,
    missing,
    values,
    refusal,
    created,
    uploads,
    limits,
    capacitor: cors.CAPACITOR_ORIGINS,
  }),
)
