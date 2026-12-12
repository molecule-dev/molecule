import { isUuid } from '../../../packages/api/utilities/validation/src/isUuid.ts'
import { bond } from '@molecule/api-bond'
import { createAnalyticsMiddleware } from '@molecule/api-middleware-analytics'
import { createRequestLoggingMiddleware } from '@molecule/api-middleware-request-logging'
import * as cookies from '@molecule/api-middleware-cookie-parser'
import * as express from '@molecule/api-middleware-cookie-parser-express'
import * as hono from '@molecule/api-middleware-cookie-parser-hono'
import * as u from '@molecule/api-utilities-validation'
import { z } from 'zod'
const now = 1700000000000
let clock = now
Date.now = () => clock
const events = []
const logger = Object.fromEntries(
  ['info', 'warn', 'error'].map((name) => [name, (...args) => events.push([name, ...args])]),
)
bond('logger', logger)
bond('analytics', { track: async (event) => events.push(event) })
const log = createRequestLoggingMiddleware({
  baseFields: { app: 'ruby' },
  resolveFields: (req, res) => {
    if (res.statusCode === 500) throw new Error('test')
    return { id: req.id }
  },
})
const track = createAnalyticsMiddleware()
for (const status of [200, 401, 500, 204]) {
  const req = {
    method: 'POST',
    id: 42,
    path: status === 204 ? '/health' : '/route',
    url: '/route?private=1',
  }
  const callbacks = []
  const res = { statusCode: status, on: (event, fn) => callbacks.push(fn) }
  log(req, res, () => track(req, res, () => {}))
  clock += 15
  for (const callback of callbacks) callback()
}
clock = now
const missing = []
for (const fn of [cookies.getCookieParser, cookies.createCookieParserMiddleware]) {
  try {
    fn()
  } catch (e) {
    missing.push(e.message)
  }
}
const key = await hono.importCookieKey('former')
const value = 'j:{"x":"a+b"}'
const serialized = await hono.serializeCookie(
  'session',
  value,
  { signed: true, secure: true, httpOnly: true, sameSite: 'lax', maxAge: 2550 },
  key,
)
const header =
  serialized.split(';')[0] +
  '; bad=s:bad.signature; flags=j%3Afalse; data=j:%5B1%2C2%5D; q="hello"; a=1; a=2; raw=%ZZ; plus=a+b; ignored'
const parsed = {}
for (const [name, adapter] of Object.entries({ express, hono })) {
  const errors = []
  for (const secret of [[], [''], ['a', '']]) {
    try {
      adapter.cookieParserFactory(secret)
    } catch (e) {
      errors.push(e.message)
    }
  }
  const results = []
  for (const secret of [undefined, ['current', 'former'], 'other']) {
    const req = { headers: { cookie: header } }
    cookies.setCookieParserFactory(adapter.cookieParserFactory)
    cookies.setCookieParser(cookies.createCookieParserMiddleware(secret))
    let calls = 0
    await cookies.cookieParser(req, {}, () => calls++)
    await cookies.cookieParser(req, {}, () => calls++)
    results.push([req.cookies, req.signedCookies, calls, cookies.hasCookieParser()])
  }
  parsed[name] = { errors, results }
}
const inputs = [
  'a@b.c',
  'a@b.org',
  'a@b',
  'a b@x.y',
  '"a b"@example.net',
  'user@[127.0.0.1]',
  'a..b@host.test',
  '00000000-0000-0000-0000-000000000000',
  'c65f9c8d-81f9-4376-93ea-3574d5adbf21',
  'c65f9c8d-81f9-7376-93ea-3574d5adbf21',
]
const validation = inputs.map((s) => [s, u.isEmail(s), u.isEmail(s, true), u.isUuid(s), isUuid(s)])
const schema = z.object({
  name: z.string().min(2, 'too short'),
  tags: z.array(z.string().min(2, 'invalid')),
})
const valid = { name: 'Ruby', tags: ['api'] }
const invalid = { name: 'a', tags: ['x'] }
let error
try {
  u.getValidProps({ name: 'user', schema, props: invalid })
} catch (e) {
  error = e.message
}
const props = [
  u.getValidProps({ name: 'user', schema, props: valid }),
  u.validate(schema, valid),
  u.safeParse(schema, valid),
  u.safeParse(schema, invalid).success,
  error,
]
console.log(JSON.stringify({ events, missing, serialized, header, parsed, validation, props }))
