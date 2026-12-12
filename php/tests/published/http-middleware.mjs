import * as hono from '@molecule/api-middleware-cookie-parser-hono'
import * as express from '@molecule/api-middleware-cookie-parser-express'
import { corsFactory as honoCors } from '@molecule/api-middleware-cors-hono'
import { corsFactory as expressCors } from '@molecule/api-middleware-cors-express'
const results = {}
Date.now = () => Date.UTC(2026, 1, 1)
const key = await hono.importCookieKey('previous')
const options = { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: 60500 }
const line = await hono.serializeCookie('example', 'j:{"role":"test"}', options, key)
const cookie = line.split(';')[0]
for (const [kind, api, factory] of [
  ['express', express, expressCors],
  ['hono', hono, honoCors],
]) {
  const cookies = [],
    cors = []
  for (const header of [
    cookie + '; plain=one%20two; plain=second; x=j%3Afalse',
    cookie + 'x; quoted="a+b"; invalid=%xx; missing; array=j%3A%5B%5D',
    'a=s%3Ainvalid; bad=j%3A%7B; json=j%3A%7B%22x%22%3A1%7D',
  ]) {
    const req = { headers: { cookie: header } }
    await api.cookieParserFactory(['current', 'previous'])(req, {}, () => {})
    cookies.push({ header, cookies: req.cookies, signed: req.signedCookies })
  }
  let invalid
  try {
    api.cookieParserFactory([''])
  } catch (e) {
    invalid = e.message
  }
  for (const options of [
    {
      origin: ['https://app.test'],
      credentials: true,
      exposedHeaders: 'authorization, set-authorization',
    },
    {
      origin: true,
      methods: ['GET', 'POST'],
      allowedHeaders: ['authorization', 'content-type'],
      maxAge: 600,
      optionsSuccessStatus: 200,
    },
    { origin: '*', credentials: true },
  ]) {
    for (const method of ['GET', 'OPTIONS'])
      for (const origin of ['https://app.test', 'https://other.test']) {
        const item = { options, method, origin, headers: {}, next: false }
        const res = {
          statusCode: 200,
          status(code) {
            this.statusCode = code
            return this
          },
          setHeader(k, v) {
            item.headers[k.toLowerCase()] = String(v)
          },
          getHeader(k) {
            return item.headers[k.toLowerCase()]
          },
          end() {
            item.status = this.statusCode
          },
        }
        try {
          await factory(options)(
            { method, headers: { origin, 'access-control-request-headers': 'Content-Type' } },
            res,
            () => {
              item.next = true
            },
          )
        } catch (e) {
          item.error = e.message
        }
        cors.push(item)
      }
  }
  results[kind] = { cookies, invalid, line, options, cors }
}
console.log(JSON.stringify(results))
