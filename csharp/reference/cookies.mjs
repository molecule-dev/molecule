import { createHmac } from 'node:crypto'
import * as express from '@molecule/api-middleware-cookie-parser-express'
import * as hono from '@molecule/api-middleware-cookie-parser-hono'
const parse = [],
  serialize = []
Date.now = () => 1780000000123
const sign = (v, k) =>
  's:' + v + '.' + createHmac('sha256', k).update(v).digest('base64').slice(0, -1)
for (const [kind, api] of Object.entries({ express, hono })) {
  for (const keys of [undefined, ['one'], ['two', 'one'], [], [''], ['a', '']]) {
    for (const cookie of [
      '',
      'a=1;b=2',
      'a=1; a=2; name = quoted; single',
      'a="hello";b="j:true"',
      'j=j:%7B%22foo%22%3A1%7D; b=j:false; a=j:0; y=j:null; c=j:[]; d=j:""; bad=j:{',
      'a=%E0%A4%A; a=%23; c=%20%zz',
      's=s:broken; x=s:; t=s:abc.123',
      'a+b=hello+there; __proto__=hi; constructor=no; =blank;nameless',
      'a=;b=0;c=word=second',
      ...['', 'value', 'data.with.dots', 'j:{"n":1}', 'j:0', '心🙂'].flatMap((v) =>
        ['one', 'two', 'three'].flatMap((k) => {
          const s = encodeURIComponent(sign(v, k))
          return ['x=' + s + '; x=other', 'x=' + s + 'a', 'x=' + s.slice(0, -1) + '!']
        }),
      ),
    ]) {
      const row = { kind, keys, cookie }
      try {
        const req = { headers: { cookie } }
        let next = 0
        const middleware = api.cookieParserFactory(keys)
        await middleware(req, {}, () => next++)
        req.headers.cookie = 'override=yes'
        await middleware(req, {}, () => next++)
        row.result = {
          cookies: req.cookies,
          signedCookies: req.signedCookies,
          next,
          hasKey: !!(req.secret || req.cookieKey),
        }
      } catch (e) {
        row.error = e.message
      }
      parse.push(row)
    }
  }
}
for (const secret of [undefined, 'one'])
  for (const name of ['test', 'bad;name', 'a_b'])
    for (const value of ['abc', '心🙂', "a=b+ c!~*'()", '%20;\n'])
      for (const options of [
        {},
        { signed: true },
        {
          httpOnly: true,
          secure: true,
          sameSite: 'none',
          maxAge: 1501,
          domain: 'example.org',
          path: '/app',
          partitioned: true,
          priority: 'high',
        },
        { maxAge: -1, sameSite: true },
        { sameSite: 'lax', signed: true, secure: true },
        { domain: 'bad;host' },
        { path: 'bad;path' },
      ]) {
        const row = { secret, name, value, options }
        try {
          row.result = await hono.serializeCookie(
            name,
            value,
            options,
            secret ? await hono.importCookieKey(secret) : undefined,
          )
        } catch (e) {
          row.error = e.message
        }
        serialize.push(row)
      }
console.log(JSON.stringify({ parse, serialize }))
