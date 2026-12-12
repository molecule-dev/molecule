import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const moduleUrl = pathToFileURL(process.env.MOLECULE_TEST_SERVER_HONO_JS_MODULE)
const { createServer } = await import(moduleUrl)
const { setupDefaultBonds } = await import(
  new URL('../../api-bonds-default-hono/dist/index.js', moduleUrl)
)
const { corsFactory } = await import(
  new URL('../../api-middleware-cors-hono/dist/index.js', moduleUrl)
)
const { setCors } = await import(new URL('../../api-middleware-cors/dist/index.js', moduleUrl))
let unconfiguredRejected = false
try {
  await createServer({ mount() {} })
} catch {
  unconfiguredRejected = true
}

const origin = 'https://app.example.test'
const app = await createServer({
  setup: () =>
    setupDefaultBonds({
      env: { APP_ORIGIN: origin, JWT_HMAC_SECRET: randomBytes(32).toString('hex') },
    }),
  production: true,
  clientAddress: (request) =>
    new URL(request.url).pathname.includes('/rust-address') ? '192.0.2.20' : undefined,
  beforeBodyParser(root) {
    root.post('/rust-webhook', async (context) => {
      const body = await context.req.raw.text()
      return context.text(body)
    })
  },
  mount(router) {
    router.get('/rust-sample/:id', (request, response) => {
      response.setHeader('X-Rust-Sample', 'published')
      response.json({
        id: request.params.id,
        rawPath: new URL(request.fetchRequest.url).pathname,
        value: request.query.value,
      })
    })
    router.post('/rust-json', (request, response) => {
      response.json({ body: request.body })
    })
    router.get('/rust-empty', (_request, response) => {
      response.status(204).end()
    })
    router.get('/rust-address', (request, response) => {
      response.json({ address: request.ip })
    })
    router.get('/rust-error', (_request, response, next) => {
      response.setHeader('Authorization', 'Bearer rust-synthetic')
      response.setHeader('Set-Cookie', 'rust-synthetic=discard')
      next({ statusCode: 409, errorKey: 'rust.fixture.conflict', message: 'Conflict' })
    })
    router.get('/rust-unauthorized', (_request, _response, next) => next('Unauthorized.'))
    router.get('/rust-unhandled', (_request, response) => {
      response.setHeader('Authorization', 'Bearer rust-synthetic')
      response.setHeader('Set-Cookie', 'rust-synthetic=discard')
      throw new Error('rust-fixture-private-details')
    })
    router.get('/rust-stream', (_request, response) => {
      response.setHeader('Content-Type', 'text/event-stream')
      response.flushHeaders()
      response.write('data: rust-first\n\n')
      setImmediate(() => response.end('data: rust-second\n\n'))
    })
  },
})
const results = []
for (const [method, path, body] of [
  ['GET', '/health'],
  ['GET', '/api/rust-sample/rust-row?value=normal'],
  ['GET', '/api/rust-sample/rust-row/?value=trailing'],
  ['GET', '/api/rust-sample/rust-row?value=rust-first&value=rust%2Bsecond'],
  ['HEAD', '/api/rust-sample/rust-row?value=head'],
  ['POST', '/api/rust-json', '{"rust":true}'],
  ['POST', '/rust-webhook', '{"rust":malformed'],
  ['GET', '/api/rust-empty'],
  ['GET', '/api/rust-missing'],
  ['GET', '/api/rust-address'],
  ['GET', '/api/rust-error'],
  ['GET', '/api/rust-unauthorized'],
  ['GET', '/api/rust-unhandled'],
  ['GET', '/api/rust-stream'],
  ['HEAD', '/api/rust-stream'],
  ['PUT', '/api/rust-json'],
]) {
  const response = await app.request(path, {
    method,
    headers: {
      origin,
      ...(body === undefined ? undefined : { 'content-type': 'application/json' }),
    },
    body,
  })
  const content = await response.text()
  results.push({
    method,
    path,
    status: response.status,
    contentType: response.headers.get('content-type'),
    cors: response.headers.get('access-control-allow-origin'),
    security: response.headers.get('content-security-policy'),
    hsts: response.headers.get('strict-transport-security'),
    sample: response.headers.get('x-rust-sample'),
    authorization: response.headers.get('authorization'),
    cookie: response.headers.get('set-cookie'),
    body:
      path === '/health'
        ? {
            status: JSON.parse(content).status,
            millis: /[.][0-9]{3}Z$/.test(JSON.parse(content).timestamp),
          }
        : path === '/api/rust-error' || path === '/api/rust-unhandled'
          ? JSON.parse(content)
          : content,
  })
}
setCors(
  corsFactory({
    origin(_origin, callback) {
      callback(new Error('rust-fixture-private-origin-error'))
    },
  }),
)
const failed = await app.request('/api/rust-empty', { method: 'GET', headers: { origin } })
const originFailure = {
  status: failed.status,
  contentType: failed.headers.get('content-type'),
  allowOrigin: failed.headers.get('access-control-allow-origin'),
  body: await failed.json(),
}
process.stdout.write(JSON.stringify({ unconfiguredRejected, results, originFailure }))
