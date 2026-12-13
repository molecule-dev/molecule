import * as body from '@molecule/api-middleware-body-parser'
import * as cookie from '@molecule/api-middleware-cookie-parser'
import * as cors from '@molecule/api-middleware-cors'
const result = []
function error(fn) {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('expected exception')
}
for (const [get, set, has, invoke, getFactory, setFactory, create, args] of [
  [
    body.getBodyParser,
    body.setBodyParser,
    body.hasBodyParser,
    body.bodyParser,
    body.getJsonParserFactory,
    body.setJsonParserFactory,
    body.createJsonParser,
    [{ strict: true }],
  ],
  [
    cookie.getCookieParser,
    cookie.setCookieParser,
    cookie.hasCookieParser,
    cookie.cookieParser,
    cookie.getCookieParserFactory,
    cookie.setCookieParserFactory,
    cookie.createCookieParserMiddleware,
    [['a', 'b'], {}],
  ],
  [
    cors.getCors,
    cors.setCors,
    cors.hasCors,
    cors.cors,
    cors.getCorsFactory,
    cors.setCorsFactory,
    cors.createCorsMiddleware,
    [{ credentials: true }],
  ],
]) {
  const trace = [has(), error(get), getFactory(), error(() => create(...args))]
  const next = () => trace.push('next')
  for (const id of [1, 2]) {
    const parser = (req, res, n) => {
      trace.push([id, req.path])
      n()
    }
    set(parser)
    trace.push(has(), parser === get())
    invoke({ path: '/example' }, {}, next)
  }
  const factory = (...args) => {
    trace.push(args)
    return get()
  }
  setFactory(factory)
  trace.push(getFactory() === factory)
  create(...args)({ path: '/factory' }, {}, next)
  result.push(trace)
}
const uploads = [
  body.DEFAULT_MAX_FILE_BYTES,
  body.DEFAULT_MAX_FIELDS,
  body.DEFAULT_MAX_FIELD_BYTES,
  body.getUploadParserFactory(),
]
const parser = body.createUploadParser({ field: 'docs' })
const req = {}
const next = (e) => uploads.push(e?.message ?? 'next')
parser(req, {}, next)
const factory = (options) => {
  uploads.push(options)
  return (req, res, next) => next()
}
body.setUploadParserFactory(factory)
uploads.push(body.getUploadParserFactory() === factory)
parser(req, {}, next)
parser(req, {}, next)
uploads.push(body.getParsedUploads(req))
body.setParsedUploads(req, 'docs', [{ id: 'one' }])
body.setParsedUploads(req, 'photos', [{ id: 'two' }])
body.setParsedUploads(req, 'docs', [{ id: 'three' }])
uploads.push(
  body.getParsedUploads(req),
  body.getParsedUploads(req, 'docs'),
  body.getParsedUploads(req, 'missing'),
)
const origins = [
  'https://localhost',
  'http://localhost:5000',
  'http://localhost.evil',
  'https://127.0.0.1:8000',
  'http://[::1]:8000',
  'https://example.net',
  'https://test.site',
  'https://demo.app',
  'custom://-',
  'capacitor://localhost',
  'capacitor-electron://-',
  'null',
  '*',
]
const configs = [
  {},
  { NODE_ENV: 'development' },
  { NODE_ENV: 'test' },
  { CAPACITOR_ANDROID: 'true', CAPACITOR_ANDROID_HOSTNAME: 'invalid/' },
  { CAPACITOR_ANDROID: '1', CAPACITOR_ANDROID_HOSTNAME: 'demo.app' },
  {
    APP_ORIGIN: ' https://Example.net:443/a, https://test.site/, ',
    APP_URL: 'https://example.net',
    SITE_ORIGIN: 'https://test.site',
    CORS_ORIGIN: 'https://demo.app',
    APP_URL_SCHEME: 'custom',
  },
]
const policies = configs.map((config) => {
  const options = cors.createDefaultCorsOptions(config)
  return [
    config,
    options.credentials,
    options.exposedHeaders,
    options.origin.filter((o) => typeof o === 'string'),
    origins.map((value) =>
      options.origin.some((o) => (typeof o === 'string' ? value === o : o.test(value))),
    ),
  ]
})
console.log(
  JSON.stringify({ result, uploads, origins, policies, capacitor: cors.CAPACITOR_ORIGINS }),
)
