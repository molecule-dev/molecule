import { Readable } from 'node:stream'
import { gzipSync, deflateSync, brotliCompressSync } from 'node:zlib'
import { bond } from '@molecule/api-bond'
import { resetBondFailureThrottleForTests } from '@molecule/api-analytics'
import * as hono from '@molecule/api-middleware-body-parser-hono'
import * as express from '@molecule/api-middleware-body-parser-express'

const tracked = []
bond('analytics', {
  async identify() {},
  async track(event) {
    tracked.push({
      name: event.name,
      bond: event.properties?.bond,
      operation: event.properties?.operation,
      errorName: event.properties?.errorName,
    })
  },
  async page() {},
})

function takeTelemetry() {
  resetBondFailureThrottleForTests()
  return tracked.splice(0, tracked.length)
}

const rows = []
for (const [kind, api] of Object.entries({ hono, express }))
  for (const options of [
    undefined,
    {},
    { strict: false },
    { limit: '8b' },
    { type: 'application/*+json' },
    { type: ['application/json', 'text/*'], strict: false, limit: '0.03kb' },
  ])
    for (const type of [
      'application/json',
      'application/json; charset=utf-8',
      'text/plain',
      'application/x-test+json',
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=a',
    ])
      for (const body of [
        '',
        '{}',
        ' true',
        'null',
        '"word"',
        ' []',
        '1',
        'invalid',
        '{bad}',
        '{"value":"心🙂"}',
        '{"val":1,"val":2}',
        'a=42&b=true&c=%22text%22&d=&a=b&__proto__=ok',
        'a=%7B%22v%22%3A1%7D&b=1+2',
        'a=b&'.repeat(101),
      ]) {
        const row = { kind, options, type, body }
        const bytes = Buffer.from(body)
        const headers = { 'content-type': type, 'content-length': String(bytes.length) }
        const req =
          kind === 'hono'
            ? { fetchRequest: new Request('http://localhost/', { method: 'POST', body, headers }) }
            : Object.assign(Readable.from([bytes]), { headers, method: 'POST' })
        const mw = options ? api.jsonParserFactory(options) : api.provider
        const outcome = await new Promise((resolve, reject) => {
          const res = {
            status(code) {
              this.code = code
              return this
            },
            send(payload) {
              resolve({ status: this.code, payload })
            },
          }
          Promise.resolve(
            mw(req, res, (error) =>
              resolve(
                error
                  ? kind === 'hono'
                    ? { error: error.message }
                    : { status: error.statusCode, errorKey: error.errorKey }
                  : { next: true },
              ),
            ),
          ).catch(reject)
        })
        row.expected = { ...outcome, body: req.body, rawBody: req.rawBody }
        rows.push(row)
      }

// Express extended checks
async function runExpress(mw, headers, buf) {
  const req = Object.assign(Readable.from(buf ? [buf] : []), {
    headers: { ...headers },
    method: 'POST',
  })
  return new Promise((resolve) => {
    const res = {
      status(code) {
        this.code = code
        return this
      },
      send(payload) {
        resolve({ status: this.code, payload })
      },
      json(payload) {
        resolve({ status: this.code, payload })
      },
    }
    mw(req, res, (error) =>
      resolve(
        error
          ? {
              status: error.statusCode,
              errorKey: error.errorKey ?? null,
              type: error.type ?? null,
              message: error.message,
            }
          : { next: true, body: req.body, rawBody: req.rawBody },
      ),
    )
  })
}

const sampleTypes = [
  undefined,
  '',
  'application/x-www-form-urlencoded',
  'application/x-www-form-urlencoded; charset=UTF-8',
  'APPLICATION/X-WWW-FORM-URLENCODED;charset=utf-8',
  'application/x-www-form-urlencoded-extra',
  'multipart/form-data; boundary=abc',
  'MULTIPART/mixed; boundary=xyz',
  'text/plain',
  'application/json',
]
const typePredicates = sampleTypes.map((ct) => ({
  contentType: ct ?? null,
  isUrlEncoded: express.isUrlEncoded(ct),
  isMultipartBody: express.isMultipartBody(ct),
}))

const jsonBuf = Buffer.from('{"ok":1}')
const expressExtras = {
  typePredicates,
  gzipDefault: await runExpress(
    express.provider,
    {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(gzipSync(jsonBuf).length),
    },
    gzipSync(jsonBuf),
  ),
  deflateDefault: await runExpress(
    express.provider,
    {
      'content-type': 'application/json',
      'content-encoding': 'deflate',
      'content-length': String(deflateSync(jsonBuf).length),
    },
    deflateSync(jsonBuf),
  ),
  brDefault: await runExpress(
    express.provider,
    {
      'content-type': 'application/json',
      'content-encoding': 'br',
      'content-length': String(brotliCompressSync(jsonBuf).length),
    },
    brotliCompressSync(jsonBuf),
  ),
  bogusEncoding: await runExpress(
    express.provider,
    {
      'content-type': 'application/json',
      'content-encoding': 'bogus',
      'content-length': String(jsonBuf.length),
    },
    jsonBuf,
  ),
  gzipInflateFalse: await runExpress(
    express.jsonParserFactory({ inflate: false }),
    {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(gzipSync(jsonBuf).length),
    },
    gzipSync(jsonBuf),
  ),
  charsetLatin1: await runExpress(
    express.provider,
    {
      'content-type': 'application/json; charset=latin1',
      'content-length': String(jsonBuf.length),
    },
    jsonBuf,
  ),
  charsetIso: await runExpress(
    express.provider,
    {
      'content-type': 'application/json; charset=iso-8859-1',
      'content-length': String(jsonBuf.length),
    },
    jsonBuf,
  ),
}

{
  let seen = null
  const mw = express.jsonParserFactory({
    verify: (_req, _res, buf, enc) => {
      seen = { len: buf.length, enc }
    },
  })
  expressExtras.verifyOk = {
    outcome: await runExpress(
      mw,
      { 'content-type': 'application/json', 'content-length': String(jsonBuf.length) },
      jsonBuf,
    ),
    seen,
  }
}
{
  const mw = express.jsonParserFactory({
    verify: () => {
      throw new Error('bad sig')
    },
  })
  expressExtras.verifyFail = await runExpress(
    mw,
    { 'content-type': 'application/json', 'content-length': String(jsonBuf.length) },
    jsonBuf,
  )
}
{
  const okName = 'k'.repeat(100) + '=1'
  expressExtras.formName100 = await runExpress(
    express.provider,
    {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(okName.length),
    },
    Buffer.from(okName),
  )
  const longName = 'k'.repeat(101) + '=1'
  expressExtras.formName101 = await runExpress(
    express.provider,
    {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(longName.length),
    },
    Buffer.from(longName),
  )
  const bigField = 'a=' + 'x'.repeat(1024 * 1024 + 1)
  expressExtras.formFieldOver1MiB = await runExpress(
    express.provider,
    {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(bigField.length),
    },
    Buffer.from(bigField),
  )
  const bigTotal = 'a=' + 'x'.repeat(1024 * 1024) + '&b=' + 'y'.repeat(1024 * 1024) + '&c=1'
  expressExtras.formTotalOver2MiB = await runExpress(
    express.provider,
    {
      'content-type': 'application/x-www-form-urlencoded',
      'content-length': String(bigTotal.length),
    },
    Buffer.from(bigTotal),
  )
}

// Multipart error, disconnect, cleanup & telemetry cases
const boundary = 'molbound'
function mpBody(parts) {
  return (
    parts
      .map((p) => {
        const hdr = p.filename
          ? `Content-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.type || 'text/plain'}`
          : `Content-Disposition: form-data; name="${p.name}"`
        return `--${boundary}\r\n${hdr}\r\n\r\n${p.data}\r\n`
      })
      .join('') + `--${boundary}--\r\n`
  )
}
const mpHeaders = { 'content-type': `multipart/form-data; boundary=${boundary}` }

async function runMultipart(mw, body, { preRead = false, disconnectAfterFirstChunk = false } = {}) {
  const buf = Buffer.from(body)
  let req
  if (preRead) {
    req = Object.assign(Readable.from([buf]), { headers: mpHeaders, method: 'POST' })
    for await (const _ of req) {
      // drain before parser runs
    }
  } else if (disconnectAfterFirstChunk) {
    const mid = Math.floor(buf.length / 2)
    req = Object.assign(
      new Readable({
        read() {
          if (!this._sent) {
            this._sent = true
            this.push(buf.subarray(0, mid))
            setTimeout(() => {
              this.complete = false
              this.emit('close')
            }, 15)
          }
        },
      }),
      { headers: mpHeaders, method: 'POST', complete: false },
    )
  } else {
    req = Object.assign(Readable.from([buf]), {
      headers: mpHeaders,
      method: 'POST',
      complete: true,
    })
  }

  return new Promise((resolve) => {
    let settled = false
    const done = (v) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    const res = {
      headersSent: false,
      statusCode: 200,
      _listeners: [],
      status(code) {
        this.statusCode = code
        return this
      },
      json(payload) {
        this.headersSent = true
        done({ status: this.statusCode, payload })
      },
      once(ev, fn) {
        this._listeners.push([ev, fn])
      },
    }
    mw(req, res, (err) => {
      if (err) done({ nextError: err.message })
      else done({ next: true })
    })
    if (disconnectAfterFirstChunk) {
      setTimeout(() => done({ silent: true }), 80)
    }
  })
}

takeTelemetry()
const multipartCases = {}

// 1. storage() throws -> storage telemetry
{
  const mw = express.uploadParserFactory({
    field: 'file',
    storage: () => {
      throw new Error('storage down')
    },
  })
  const out = await runMultipart(mw, mpBody([{ name: 'file', filename: 'a.txt', data: 'hi' }]))
  multipartCases.storageError = { outcome: out, telemetry: takeTelemetry() }
}

// 2. upload fails on 2nd file -> upload telemetry + deletes 1st stored file
{
  const deleted = []
  let n = 0
  const mw = express.uploadParserFactory({
    field: 'file',
    maxFiles: 2,
    storage: () => ({
      upload(_field, stream) {
        const id = 'f-' + ++n
        stream.resume()
        if (n === 2) {
          return { id, uploadPromise: Promise.reject(new Error('disk full')) }
        }
        return { id, uploadPromise: Promise.resolve() }
      },
      async abortUpload() {},
      async deleteFile(id) {
        deleted.push(id)
      },
    }),
  })
  const out = await runMultipart(
    mw,
    mpBody([
      { name: 'file', filename: 'a.txt', data: 'one' },
      { name: 'file', filename: 'b.txt', data: 'two' },
    ]),
  )
  multipartCases.uploadError = { outcome: out, deleted, telemetry: takeTelemetry() }
}

// 3. abort fails + delete fails on cleanup -> abort & cleanup telemetry, refusal survives
{
  let aborted = 0
  let deleted = 0
  const mw = express.uploadParserFactory({
    field: 'file',
    maxFiles: 1,
    storage: () => ({
      upload(_field, stream) {
        stream.resume()
        let resolveUpload
        const uploadPromise = new Promise((r) => {
          resolveUpload = r
        })
        return {
          id: 'f-live',
          uploadPromise,
          _resolve: resolveUpload,
        }
      },
      async abortUpload(file) {
        aborted++
        file._resolve()
        throw new Error('abort failed')
      },
      async deleteFile() {
        deleted++
        throw new Error('delete failed')
      },
    }),
  })
  const out = await runMultipart(
    mw,
    mpBody([
      { name: 'file', filename: 'a.txt', data: 'one' },
      { name: 'file', filename: 'b.txt', data: 'two' },
    ]),
  )
  multipartCases.abortAndCleanupError = {
    outcome: out,
    aborted,
    deleted,
    telemetry: takeTelemetry(),
  }
}

// 4. partsLimit (maxFiles + 1 + maxFields) -> 413 payloadTooLarge
{
  const mw = express.uploadParserFactory({
    field: 'file',
    maxFiles: 1,
    maxFields: 1,
    required: false,
    storage: () => ({
      upload(_f, s) {
        s.resume()
        return { id: 'f1', uploadPromise: Promise.resolve() }
      },
      async abortUpload() {},
      async deleteFile() {},
    }),
  })
  // partsLimit = 1 + 1 + 1 = 3; 4 parts triggers partsLimit
  const out = await runMultipart(
    mw,
    mpBody([
      { name: 'a', data: '1' },
      { name: 'file', filename: 'f.txt', data: 'ok' },
      { name: 'b', data: '2' },
      { name: 'c', data: '3' },
    ]),
  )
  multipartCases.partsLimit = { outcome: out, telemetry: takeTelemetry() }
}

// 5. pre-read body -> error
{
  const mw = express.uploadParserFactory({
    field: 'file',
    storage: () => ({
      upload() {
        throw new Error('unused')
      },
      async abortUpload() {},
      async deleteFile() {},
    }),
  })
  const out = await runMultipart(mw, mpBody([{ name: 'file', filename: 'a.txt', data: 'hi' }]), {
    preRead: true,
  })
  multipartCases.preRead = { outcome: out, telemetry: takeTelemetry() }
}

// 6. Client disconnect mid-upload -> silent + deletes stored file
{
  const deleted = []
  const mw = express.uploadParserFactory({
    field: 'file',
    maxFiles: 2,
    storage: () => ({
      upload(_f, s) {
        s.resume()
        return { id: 'f-disc', uploadPromise: Promise.resolve() }
      },
      async abortUpload() {},
      async deleteFile(id) {
        deleted.push(id)
      },
    }),
  })
  const out = await runMultipart(
    mw,
    mpBody([
      { name: 'file', filename: 'a.txt', data: 'one' },
      { name: 'file', filename: 'b.txt', data: 'x'.repeat(200) },
    ]),
    { disconnectAfterFirstChunk: true },
  )
  multipartCases.disconnect = { outcome: out, deleted, telemetry: takeTelemetry() }
}

console.log(JSON.stringify({ rows, expressExtras, multipartCases }))
