import * as cors from '@molecule/api-middleware-cors'
import { corsFactory as express } from '@molecule/api-middleware-cors-express'
import { corsFactory as hono } from '@molecule/api-middleware-cors-hono'

const env = {
  APP_ORIGIN: ' https://App.test:443/foo,https://site.test:3000/foo',
  CORS_ORIGIN: 'https://app.test',
  APP_URL_SCHEME: 'myapp',
  CAPACITOR_ANDROID: '1',
  CAPACITOR_ANDROID_HOSTNAME: 'custom.test',
}
const origins = [
  'https://app.test',
  'https://site.test:3000',
  'https://other.invalid',
  'https://custom.test',
  'capacitor://localhost',
  'myapp://-',
  'http://localhost:3000',
  'https://127.0.0.1',
  'null',
  null,
]
const errors = []
for (const fn of [cors.getCors, cors.createCorsMiddleware]) {
  try {
    fn()
  } catch (e) {
    errors.push(e.message)
  }
}
const output = { env, errors }
for (const [profile, factory] of Object.entries({ express, hono })) {
  cors.setCorsFactory(factory)
  const cases = []
  for (const mode of ['production', 'development', 'custom', 'wildcard', 'disabled']) {
    const defaults = cors.createDefaultCorsOptions({ ...env, NODE_ENV: mode })
    const options =
      mode === 'custom'
        ? {
            origin: ['https://app.test'],
            allowedHeaders: ['X-Test', 'Content-Type'],
            methods: ['HEAD', 'PUT'],
            exposedHeaders: ['Authorization', 'Content-Disposition'],
            maxAge: 300,
            optionsSuccessStatus: 200,
          }
        : mode === 'wildcard'
          ? { origin: '*', credentials: true }
          : mode === 'disabled'
            ? { origin: false }
            : defaults
    try {
      cors.setCors(cors.createCorsMiddleware(options))
    } catch (e) {
      cases.push({ mode, error: e.message })
      continue
    }
    for (const origin of origins)
      for (const method of ['GET', 'OPTIONS']) {
        const headers = {}
        const res = {
          statusCode: 200,
          status(code) {
            this.statusCode = code
            return this
          },
          setHeader(k, v) {
            headers[k.toLowerCase()] = String(v)
          },
          getHeader(k) {
            return headers[k.toLowerCase()]
          },
          end() {},
        }
        const req = {
          method,
          headers: { 'access-control-request-headers': 'Content-Type, X-Test' },
        }
        if (origin) req.headers.origin = origin
        await cors.cors(req, res, () => (res.statusCode = 201))
        cases.push({ mode, origin, method, status: res.statusCode, headers })
      }
  }
  output[profile] = cases
}
console.log(JSON.stringify(output))
