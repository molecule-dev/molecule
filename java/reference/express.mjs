import { cookieParserFactory, provider } from '@molecule/api-middleware-cookie-parser-express'
import { corsFactory } from '@molecule/api-middleware-cors-express'
import { createDefaultCorsOptions } from '@molecule/api-middleware-cors'
import { createHmac, randomBytes } from 'node:crypto'
import { strict as assert } from 'node:assert'
const keys = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')]
const sign = (s, key) =>
  encodeURIComponent(
    's:' + s + '.' + createHmac('sha256', key).update(s).digest('base64').slice(0, -1),
  )
const raw = [
  'a=hello%20world; b=123+4; a=second; eq="value=="; x; __proto__=hello; lone=%ZZ; utf=%E2%98%83; bad=%FF',
  'a=j:0;b=j:null;c=j:false;d=j:[];e=j:{"x":1};f=j:invalid;g=j:true',
  'ok=' +
    sign('j:{"x":123}', keys[0]) +
    ';old=' +
    sign('alice', keys[1]) +
    ';bad=s:tampered;bad=duplicate;wrong=' +
    sign('alice', 'wrong'),
  '',
  'x=one;y=fail',
]
const cookies = []
for (const header of raw)
  for (const mode of [0, 1, 2]) {
    const req = { headers: { cookie: header } }
    const middleware =
      mode === 0
        ? provider
        : cookieParserFactory(
            keys,
            mode === 1
              ? undefined
              : {
                  decode: (v) => {
                    if (v === 'fail') throw Error('invalid')
                    return v.toUpperCase()
                  },
                },
          )
    let calls = 0
    middleware(req, {}, () => calls++)
    const saved = req.cookies
    middleware(req, {}, () => calls++)
    assert.equal(saved, req.cookies)
    assert.equal(calls, 2)
    assert.equal(req.secret, mode === 0 ? undefined : keys[0])
    cookies.push([req.cookies, req.signedCookies])
  }
const invalid = []
for (const key of [[], [''], ['a', '']])
  try {
    cookieParserFactory(key)
  } catch (e) {
    invalid.push(e.message)
  }
const cors = []
const options = createDefaultCorsOptions({ APP_ORIGIN: 'https://demo.test/path' })
for (const custom of [false, true])
  for (const method of ['GET', 'OPTIONS'])
    for (const origin of [
      undefined,
      'https://evil.test',
      'https://demo.test',
      'capacitor://localhost',
    ])
      for (const requested of [undefined, 'x-one, x-two']) {
        const headers = {}
        const middleware = corsFactory(
          custom
            ? {
                ...options,
                methods: ['GET', 'POST'],
                allowedHeaders: ['X-Test'],
                maxAge: 300,
                optionsSuccessStatus: 200,
              }
            : options,
        )
        const res = {
          getHeader: (k) => headers[k],
          setHeader: (k, v) => (headers[k] = v),
          end() {},
        }
        let count = 0
        middleware(
          { method, headers: { origin, 'access-control-request-headers': requested } },
          res,
          () => count++,
        )
        cors.push([headers, res.statusCode, count])
      }
console.log(JSON.stringify({ keys, raw, cookies, invalid, cors }))
