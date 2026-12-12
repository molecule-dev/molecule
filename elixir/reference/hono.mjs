import { corsFactory, provider as cors } from '@molecule/api-middleware-cors-hono'
import {
  cookieParserFactory,
  importCookieKey,
  serializeCookie,
} from '@molecule/api-middleware-cookie-parser-hono'
import { provider, jsonParserFactory } from '@molecule/api-middleware-body-parser-hono'
const corsRows = [],
  bodyRows = [],
  cookies = [],
  wire = [],
  errors = []
for (const opts of [
  null,
  {},
  { origin: true },
  { origin: ['https://app.test'], credentials: true },
  { origin: false },
  {
    origin: 'https://app.test',
    credentials: true,
    methods: ['POST', 'PATCH'],
    allowedHeaders: ['content-type', 'x-key'],
    exposedHeaders: ['x-next'],
    maxAge: 600,
    optionsSuccessStatus: 200,
  },
  { origin: ['https://app.test'], preflightContinue: true },
])
  for (const method of ['GET', 'OPTIONS'])
    for (const origin of ['https://outside.test', 'https://app.test', 'capacitor://localhost']) {
      const headers = {}
      const res = {
        status(n) {
          this.code = n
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
      let next = false
      await (opts ? corsFactory(opts) : cors)(
        { method, headers: { origin, 'access-control-request-headers': 'X-Custom' } },
        res,
        () => {
          next = true
        },
      )
      corsRows.push({ opts, method, origin, headers, status: res.code, next })
    }
for (const origin of [undefined, true, '*']) {
  const opts = { origin, credentials: true }
  try {
    corsFactory(opts)
  } catch (e) {
    errors.push({ opts, error: e.message })
  }
}
const json = 'application/json',
  form = 'application/x-www-form-urlencoded'
for (const [type, raw, opts] of [
  [json, ''],
  [json, 'null'],
  [json, 'false', { strict: false }],
  [json, '[]'],
  [json, '{'],
  [json, '{"a":1}'],
  [json, '{"a":1}', { limit: 6 }],
  [json, '{"a":1}', { limit: 7 }],
  ['application/problem+json', '{"a":1}', { type: ['application/*+json'] }],
  ['application/json; charset=utf-16', '{}'],
  [form, 'a=true&b=null&c=%22abc%22&d=x+y&d=3&list=%5B1%5D'],
  [form, Array(101).fill('a=b').join('&')],
  [form, 'x=1', {}],
  ['text/plain', 'bad'],
  ['application/xml', 'no'],
  [json, '0', { type: '*/*', strict: false }],
  [json, '\uFEFF{}'],
]) {
  const req = {
    fetchRequest: new Request('http://localhost', {
      method: 'POST',
      headers: { 'content-type': type },
      body: raw,
    }),
  }
  const res = {
    status(code) {
      this.code = code
      return this
    },
    send(v) {
      this.sent = v
    },
  }
  let error
  await (opts ? jsonParserFactory(opts) : provider)(req, res, (e) => {
    error = e?.message
  })
  bodyRows.push({
    type,
    raw,
    opts,
    body: req.body,
    rawBody: req.rawBody,
    status: res.code,
    sent: res.sent,
    error,
  })
}
Date.now = () => 1700000000000
const keys = ['current', 'previous']
for (const value of ['abc', 'j:{"x":true}', 'j:false', 'j:123', 'x.y.z', 'café + &', '=']) {
  for (const key of keys) {
    const opts = {
      signed: true,
      httpOnly: true,
      secure: true,
      maxAge: 2500,
      sameSite: 'lax',
      domain: 'example.test',
      path: '/demo',
      priority: 'high',
      partitioned: true,
    }
    const line = await serializeCookie('session', value, opts, await importCookieKey(key))
    wire.push({ key, value, opts, line })
    const header =
      line.split(';')[0] + '; session=x; bad=s:bad; x=10; x=20; y=j:false; q="abc"; malformed=%FE'
    const req = { headers: { cookie: header } }
    await cookieParserFactory(keys)(req, {}, () => {})
    cookies.push({ header, keys, parsed: req.cookies, signed: req.signedCookies })
  }
}
for (const key of [[], ['ok', ''], '']) {
  try {
    cookieParserFactory(key)
  } catch (e) {
    errors.push({ key, error: e.message })
  }
}
console.log(JSON.stringify({ corsRows, bodyRows, cookies, wire, errors }))
