import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const repoRoot = new URL('../../../', import.meta.url)
const apiRoot = new URL('packages/api/', repoRoot)
const publishedModules = new URL('./node_modules/', import.meta.url)

// Bridge workspace TS relative `.js` -> `.ts`, `@molecule/api-*` workspace packages,
// and `cookie` v2 (`parseCookie`/`stringifySetCookie`) when published node_modules has cookie 0.7.x.
const COOKIE_V2_URL = 'virtual:cookie-v2'
const COOKIE_V2_SOURCE = `
import cookie07 from ${JSON.stringify(new URL('cookie/index.js', publishedModules).href)};

function endIndex(str, min, len) {
  const idx = str.indexOf(';', min);
  return idx === -1 ? len : idx;
}
function eqIndex(str, min, max) {
  const idx = str.indexOf('=', min);
  return idx < max ? idx : -1;
}
function valueSlice(str, min, max) {
  let start = min;
  let end = max;
  do {
    const code = str.charCodeAt(start);
    if (code !== 0x20 && code !== 0x09) break;
  } while (++start < end);
  while (end > start) {
    const code = str.charCodeAt(end - 1);
    if (code !== 0x20 && code !== 0x09) break;
    end--;
  }
  return str.slice(start, end);
}
function decode(str) {
  if (str.indexOf('%') === -1) return str;
  try { return decodeURIComponent(str); } catch { return str; }
}
export function parseCookie(str, options) {
  const obj = Object.create(null);
  const len = str.length;
  if (len < 2) return obj;
  const dec = options?.decode || decode;
  let index = 0;
  do {
    const eqIdx = eqIndex(str, index, len);
    if (eqIdx === -1) break;
    const endIdx = endIndex(str, index, len);
    if (eqIdx > endIdx) {
      index = str.lastIndexOf(';', eqIdx - 1) + 1;
      continue;
    }
    const key = valueSlice(str, index, eqIdx);
    if (obj[key] === undefined) {
      obj[key] = dec(valueSlice(str, eqIdx + 1, endIdx));
    }
    index = endIdx + 1;
  } while (index < len);
  return obj;
}
export function stringifySetCookie(cookieObj, options) {
  const { name, value, ...opts } = cookieObj;
  return cookie07.serialize(name, value ?? '', { ...opts, encode: options?.encode });
}
export const parse = parseCookie;
export const serialize = stringifySetCookie;
export default { parseCookie, stringifySetCookie, parse, serialize };
`

const WORKSPACE_MAP = {
  '@molecule/api-middleware-body-parser': new URL('middleware/body-parser/src/index.ts', apiRoot)
    .href,
  '@molecule/api-middleware-body-parser-fastify': new URL(
    'bonds/middleware/body-parser-fastify/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-body-parser-nestjs': new URL(
    'bonds/middleware/body-parser-nestjs/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cookie-parser-fastify': new URL(
    'bonds/middleware/cookie-parser-fastify/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cookie-parser-nestjs': new URL(
    'bonds/middleware/cookie-parser-nestjs/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cors-fastify': new URL(
    'bonds/middleware/cors-fastify/src/index.ts',
    apiRoot,
  ).href,
  '@molecule/api-middleware-cors-nestjs': new URL(
    'bonds/middleware/cors-nestjs/src/index.ts',
    apiRoot,
  ).href,
}

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === COOKIE_V2_URL) {
      return { url: COOKIE_V2_URL, shortCircuit: true }
    }
    if (specifier === 'cookie' && context.parentURL?.startsWith(apiRoot.href)) {
      return { url: COOKIE_V2_URL, shortCircuit: true }
    }
    if (Object.hasOwn(WORKSPACE_MAP, specifier)) {
      return { url: WORKSPACE_MAP[specifier], shortCircuit: true }
    }
    if (context.parentURL?.startsWith(apiRoot.href)) {
      if (/^\.\.?\/.*\.js$/.test(specifier)) {
        return next(specifier.slice(0, -3) + '.ts', context)
      }
      if (
        !specifier.startsWith('.') &&
        !specifier.startsWith('/') &&
        !specifier.startsWith('node:')
      ) {
        return next(specifier, { ...context, parentURL: import.meta.url })
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url === COOKIE_V2_URL) {
      return { format: 'module', source: COOKIE_V2_SOURCE, shortCircuit: true }
    }
    return next(url, context)
  },
})

try {
  const { getParsedUploads } = await import('@molecule/api-middleware-body-parser')
  const bodyFastify = await import('@molecule/api-middleware-body-parser-fastify')
  const bodyNest = await import('@molecule/api-middleware-body-parser-nestjs')
  const cookieFastify = await import('@molecule/api-middleware-cookie-parser-fastify')
  const cookieNest = await import('@molecule/api-middleware-cookie-parser-nestjs')
  const corsFastify = await import('@molecule/api-middleware-cors-fastify')
  const corsNest = await import('@molecule/api-middleware-cors-nestjs')

  async function runBody(middleware, type, raw, declaredLength) {
    const stream = Readable.from([Buffer.from(raw)])
    const headers = { 'content-type': type }
    if (declaredLength !== undefined) headers['content-length'] = String(declaredLength)
    else headers['content-length'] = String(Buffer.byteLength(raw))
    const req = { headers, raw: stream, body: undefined, rawBody: undefined }
    const res = new EventEmitter()
    const result = {}
    res.status = (s) => {
      result.status = s
      return res
    }
    return new Promise((resolve) => {
      res.json = res.send = (payload) => resolve({ ...result, payload })
      const maybePromise = middleware(req, res, (error) => {
        if (error)
          resolve({ status: error.statusCode, key: error.errorKey, message: error.message })
        else {
          const out = {
            body: Buffer.isBuffer(req.body) ? req.body.toString('utf8') : req.body,
            files: getParsedUploads(req).map((f) => f.filename),
          }
          if (req.rawBody !== undefined) out.raw = req.rawBody
          resolve(out)
        }
      })
      if (maybePromise && typeof maybePromise.catch === 'function') {
        maybePromise.catch((error) =>
          resolve({ status: error.statusCode, key: error.errorKey, message: error.message }),
        )
      }
    })
  }

  async function exerciseBodyParser(mod) {
    const cases = []
    for (const [type, body, options, declaredLength] of [
      ['application/json', '{"n":1}'],
      ['application/json', '[2,3]'],
      ['application/json', 'null'],
      ['application/json', 'not json'],
      ['application/json', '4', { strict: false }],
      ['application/json', '[123]', { limit: 4 }],
      ['application/json', '{}', { limit: '1.5 kb' }, 2000],
      ['application/json', ''],
      ['text/plain', '{}'],
      ['application/custom+json', '{"ok":true}', { type: 'application/*+json' }],
      ['multipart/form-data; boundary=h', 'part'],
      ['application/x-www-form-urlencoded', 'x=1&name=New+York&x=2&bool=false&items=%5B1%2C2%5D'],
      ['application/x-www-form-urlencoded', 'x=%Aq'],
      ['application/x-www-form-urlencoded', 'x=y&'.repeat(101)],
    ]) {
      cases.push({
        type,
        body,
        options,
        declaredLength,
        result: await runBody(
          options ? mod.jsonParserFactory(options) : mod.provider,
          type,
          body,
          declaredLength,
        ),
        multipart: mod.isMultipartBody(type),
        form: mod.isUrlEncoded(type),
      })
    }

    const rawCases = []
    for (const [type, body, options] of [
      [
        'application/vnd.webhook+json',
        '{"event":"paid"}',
        { type: 'application/vnd.webhook+json', limit: '1kb' },
      ],
      ['text/plain', 'ignored', { type: 'application/octet-stream', limit: '1kb' }],
      ['application/octet-stream', '0123456789', { limit: '4b' }],
    ]) {
      rawCases.push({
        type,
        body,
        options,
        result: await runBody(mod.rawParserFactory(options), type, body),
      })
    }

    const limitErrors = []
    for (const limit of [-1, 0, '1.2.3mb', '10xb', '1e5']) {
      try {
        mod.jsonParserFactory({ limit })
      } catch (e) {
        limitErrors.push([limit, e.message])
      }
    }

    const files = []
    for (const [field, types, size, count, required = true, wrong = false] of [
      ['file', ['text/*'], 4, 1],
      ['file', ['image/jpeg'], 4, 1],
      ['file', [], 5, 1],
      ['other', [], 2, 1],
      ['file', [], 1, 2],
      ['file', [], 0, 0],
      ['file', [], 0, 0, false],
      ['file', [], 0, 1],
      ['file', [], 0, 0, true, true],
    ]) {
      const opts = { field: 'file', types, maxFileBytes: 4, required }
      const storage = () => ({
        upload(name, stream, info) {
          stream.resume()
          return { id: 'ok', filename: info.filename }
        },
        async abortUpload() {},
        async deleteFile() {},
      })
      const raw =
        '--sep\r\nContent-Disposition: form-data; name="info"\r\n\r\nabc\r\n' +
        `--sep\r\nContent-Disposition: form-data; name="${field}"; filename="a.txt"\r\nContent-Type: text/plain\r\n\r\n${'a'.repeat(size)}\r\n`.repeat(
          count,
        ) +
        '--sep--\r\n'
      const type = wrong ? 'text/plain' : 'multipart/form-data; boundary=sep'
      files.push({
        field,
        opts,
        size,
        count,
        type,
        accept: mod.acceptsType(types, 'text/plain'),
        result: await runBody(mod.uploadParserFactory({ ...opts, storage }), type, raw),
      })
    }

    return {
      cases,
      rawCases,
      limitErrors,
      files,
      limits: [1, 1024, 1536, 1048576, 5242880].map((n) => [n, mod.formatByteLimit(n)]),
    }
  }

  function exerciseCookies(mod) {
    Date.now = () => Date.UTC(2026, 1, 1)
    const options = { signed: true, httpOnly: true, secure: true, sameSite: 'lax', maxAge: 60500 }
    const signedValue = mod.signCookie('molecule', 'previous')
    const line = mod.serializeCookie('example', 'j:{"role":"test"}', options, 'previous')
    const cookie = line.split(';')[0]

    const cookies = []
    for (const header of [
      cookie + '; plain=one%20two; plain=second; x=j%3Afalse',
      cookie + 'x; quoted="a+b"; invalid=%xx; missing; array=j%3A%5B%5D',
      'a=s%3Ainvalid; bad=j%3A%7B; json=j%3A%7B%22x%22%3A1%7D',
    ]) {
      const req = { headers: { cookie: header } }
      mod.cookieParserFactory(['current', 'previous'])(req, {}, () => {})
      cookies.push({ header, cookies: req.cookies, signed: req.signedCookies, secret: req.secret })
    }
    let invalid = null
    try {
      mod.cookieParserFactory([''])
    } catch (e) {
      invalid = e.message
    }
    let missingSecret = null
    try {
      mod.serializeCookie('a', 'b', { signed: true })
    } catch (e) {
      missingSecret = e.message
    }
    return {
      signedValue,
      unsignOk: mod.unsignCookie(signedValue.slice(2), ['current', 'previous']),
      unsignBad: mod.unsignCookie(signedValue.slice(2), ['current']),
      unsignMalformed: mod.unsignCookie('no-dot', ['previous']),
      line,
      options,
      cookies,
      invalid,
      missingSecret,
    }
  }

  async function exerciseCors(mod) {
    const cors = []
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
      { origin: true, credentials: true },
      { credentials: true },
    ]) {
      for (const method of ['GET', 'OPTIONS']) {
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
            await mod.corsFactory(options)(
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
    }
    return cors
  }

  console.log(
    JSON.stringify({
      bodyParserFastify: await exerciseBodyParser(bodyFastify),
      bodyParserNestjs: await exerciseBodyParser(bodyNest),
      cookieParserFastify: exerciseCookies(cookieFastify),
      cookieParserNestjs: exerciseCookies(cookieNest),
      corsFastify: await exerciseCors(corsFastify),
      corsNestjs: await exerciseCors(corsNest),
    }),
  )
} finally {
  hooks.deregister()
}
