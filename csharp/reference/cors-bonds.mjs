import * as express from '@molecule/api-middleware-cors-express'
import * as hono from '@molecule/api-middleware-cors-hono'
for (const k of [
  'APP_ORIGIN',
  'SITE_ORIGIN',
  'CORS_ORIGIN',
  'APP_URL',
  'APP_URL_SCHEME',
  'CAPACITOR_ANDROID',
  'CAPACITOR_ANDROID_HOSTNAME',
  'NODE_ENV',
])
  delete process.env[k]
const rows = []
for (const [kind, api] of Object.entries({ express, hono }))
  for (const options of [
    undefined,
    {},
    { origin: true },
    { origin: false },
    { origin: 'https://demo.test' },
    { origin: ['https://demo.test', 'https://two.test'] },
    { origin: '*', credentials: true },
    { origin: true, credentials: true },
    { credentials: true },
    { origin: false, credentials: true },
    {
      origin: ['https://demo.test'],
      credentials: true,
      methods: ['GET', 'POST'],
      allowedHeaders: ['X-Test', 'Date'],
      exposedHeaders: ['X-Token', 'X-Request'],
      maxAge: 0,
      optionsSuccessStatus: 200,
    },
    {
      origin: ['https://demo.test'],
      methods: 'GET,POST',
      allowedHeaders: 'x-a, x-b',
      exposedHeaders: 'a, b',
      maxAge: 600,
      preflightContinue: true,
    },
  ])
    for (const method of ['GET', 'OPTIONS', 'POST'])
      for (const origin of [
        undefined,
        'https://demo.test',
        'https://deny.test',
        'capacitor://localhost',
      ])
        for (const request of [undefined, 'Authorization, Content-Type'])
          for (const vary of [undefined, 'Accept-Encoding, Origin', '*']) {
            const row = { kind, options, method, origin, request, vary }
            try {
              const handler = options === undefined ? api.provider : api.corsFactory(options)
              const headers = {}
              if (vary) headers.vary = vary
              const result = { next: 0, ended: false, headers }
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
                end() {
                  result.ended = true
                },
              }
              await handler(
                { method, headers: { origin, 'access-control-request-headers': request } },
                res,
                () => result.next++,
              )
              result.status = res.statusCode
              row.result = result
            } catch (e) {
              row.error = e.message
            }
            rows.push(row)
          }
console.log(JSON.stringify(rows))
