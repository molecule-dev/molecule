import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const packages = process.argv[2]
const allowed = 'https://rust-allowed.example.test'
const options = {
  methods: ['GET', 'POST'],
  exposedHeaders: ['x-rust-trace'],
  maxAge: 99,
  optionsSuccessStatus: 200,
}
const modifiers = {
  disabled: { origin: false },
  wildcard: {},
  reflect: { origin: true },
  fixed: { origin: allowed, credentials: true },
  list: { origin: [allowed, /^https:\/\/rust-preview\d+\.example\.test$/], credentials: true },
  continue: {
    origin: [allowed],
    allowedHeaders: ['x-rust-fixed'],
    credentials: true,
    preflightContinue: true,
  },
  predicate: {
    origin: (origin, callback) => callback(null, origin === allowed),
    credentials: true,
  },
  async: {
    origin: (origin, callback) => setImmediate(() => callback(null, origin === allowed)),
    credentials: true,
  },
  empty: { methods: [], allowedHeaders: [], exposedHeaders: [], maxAge: 0 },
  'empty-request': {},
  'missing-request': {},
}
const cases = {}
for (const backend of ['hono', 'express']) {
  const path = join(packages, `api-middleware-cors-${backend}`, 'dist/index.js')
  const { corsFactory, provider } = await import(pathToFileURL(path).href)
  const policies = Object.fromEntries(
    Object.entries(modifiers).map(([name, overrides]) => [
      name,
      corsFactory({ ...options, ...overrides }),
    ]),
  )
  policies.default = provider
  const results = {}
  for (const [name, middleware] of Object.entries(policies)) {
    results[name] = []
    for (const method of ['GET', 'OPTIONS']) {
      for (const origin of [
        allowed,
        'https://rust-denied.example.test',
        'https://rust-preview12.example.test',
        'capacitor://localhost',
        null,
      ]) {
        const headers = {}
        if (name === 'list' && method === 'GET') {
          if (origin === allowed) headers.vary = 'Accept-Encoding, origin'
          if (origin === 'https://rust-denied.example.test') headers.vary = '*'
        }
        let status = 202
        await new Promise((resolve, reject) => {
          const response = {
            statusCode: 202,
            status(code) {
              this.statusCode = code
              return this
            },
            setHeader(name, value) {
              headers[name.toLowerCase()] = String(value)
            },
            getHeader(name) {
              return headers[name.toLowerCase()]
            },
            end() {
              status = this.statusCode
              resolve()
            },
          }
          const request = {
            method,
            headers: {
              origin: origin ?? undefined,
              'access-control-request-method': 'POST',
              ...(name !== 'missing-request' && {
                'access-control-request-headers': name === 'empty-request' ? '' : 'x-rust-request',
              }),
            },
          }
          const result = middleware(request, response, (error) => {
            if (error) reject(error)
            else resolve()
          })
          Promise.resolve(result).catch(reject)
        })
        if (headers.vary) {
          headers.vary = headers.vary
            .split(',')
            .map((value) => value.trim())
            .sort()
            .join(', ')
        }
        delete headers['content-length']
        results[name].push({ method, origin, status, headers })
      }
    }
  }
  cases[backend] = results
}
assert.deepEqual(cases.hono, cases.express)
process.stdout.write(JSON.stringify(cases.hono))
