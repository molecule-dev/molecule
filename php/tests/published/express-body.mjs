import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import {
  provider,
  jsonParserFactory,
  uploadParserFactory,
  acceptsType,
  formatByteLimit,
  isMultipartBody,
  isUrlEncoded,
} from '@molecule/api-middleware-body-parser-express'
import { getParsedUploads } from '@molecule/api-middleware-body-parser'
const cases = [],
  files = []
async function run(middleware, type, raw) {
  const req = Readable.from([Buffer.from(raw)])
  req.headers = { 'content-type': type, 'content-length': String(Buffer.byteLength(raw)) }
  req.socket = Object.assign(new EventEmitter(), { readable: true })
  req.complete = false
  req.on('end', () => {
    req.complete = true
  })
  const res = new EventEmitter()
  const result = {}
  res.status = (s) => {
    result.status = s
    return res
  }
  return new Promise((resolve, reject) => {
    res.json = res.send = (payload) => resolve({ ...result, payload })
    middleware(req, res, (error) => {
      if (error) resolve({ status: error.statusCode, key: error.errorKey })
      else
        resolve({
          body: req.body,
          raw: req.rawBody,
          files: getParsedUploads(req).map((f) => f.filename),
        })
    })
  })
}
for (const [type, body, options] of [
  ['application/json', '{"n":1}'],
  ['application/json', '[2,3]'],
  ['application/json', 'null'],
  ['application/json', 'not json'],
  ['application/json', '4', { strict: false }],
  ['application/json', '[123]', { limit: 4 }],
  ['application/json; charset=latin1', '{}'],
  ['application/json', ''],
  ['text/plain', '{}'],
  ['application/custom+json', '{}', { type: 'application/*+json' }],
  ['multipart/form-data; boundary=h', 'part'],
  ['application/x-www-form-urlencoded', 'x=1&name=New+York&x=2&bool=false&items=%5B1%2C2%5D'],
  ['application/x-www-form-urlencoded', 'x=%Aq'],
  ['application/x-www-form-urlencoded', 'x=y&'.repeat(101)],
]) {
  cases.push({
    type,
    body,
    options,
    result: await run(options ? jsonParserFactory(options) : provider, type, body),
    multipart: isMultipartBody(type),
    form: isUrlEncoded(type),
  })
}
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
    accept: acceptsType(types, 'text/plain'),
    result: await run(uploadParserFactory({ ...opts, storage }), type, raw),
  })
}
console.log(
  JSON.stringify({
    cases,
    files,
    limits: [1, 1024, 1536, 1048576, 5242880].map((n) => [n, formatByteLimit(n)]),
  }),
)
