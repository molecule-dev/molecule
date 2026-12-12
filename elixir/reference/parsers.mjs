import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import { cookieParserFactory } from '@molecule/api-middleware-cookie-parser-express'
import * as body from '@molecule/api-middleware-body-parser-express'
const sign = (v, k) =>
  encodeURIComponent(
    's:' + v + '.' + createHmac('sha256', k).update(v).digest('base64').slice(0, -1),
  )
const header = [
  'first=1',
  'first=2',
  'quoted="abc"',
  'empty=',
  'bad=%Q1',
  'emoji=%F0%9F%93%A6',
  'object=j:%7B%22x%22%3A1%7D',
  'zero=j:0',
  'session=' + sign('j:{"id":7}', 'old'),
  'invalid=s:bad.signature',
  'badkey=' + sign('hello', 'other'),
  'dot=' + sign('abc.def', 'new'),
].join('; ')
const cookies = [undefined, 'new', ['new', 'old']].map((secret) => {
  const req = { headers: { cookie: header } }
  cookieParserFactory(secret)(req, {}, () => {})
  return { secret, cookies: req.cookies, signed: req.signedCookies }
})
const types = [
  'application/x-www-form-urlencoded; charset=UTF-8',
  'application/x-www-form-urlencodedx',
  'multipart/mixed',
  'MULTIPART/form-data',
  'text/plain',
  'application/json',
]
const forms = types.map((type) => [type, body.isUrlEncoded(type), body.isMultipartBody(type)])
const sizes = [1, 1024, 1536, 1048576, 1567890].map((n) => [n, body.formatByteLimit(n)])
const options = {
  field: 'file',
  types: ['text/*'],
  maxFileBytes: 6,
  maxFields: 1,
  maxFieldBytes: 5,
}
const content = 'multipart/form-data; boundary=example'
const file = (name = 'file', text = 'hello', mime = 'text/plain') =>
  '--example\r\nContent-Disposition: form-data; name="' +
  name +
  '"; filename="demo.txt"\r\nContent-Type: ' +
  mime +
  '\r\n\r\n' +
  text +
  '\r\n'
const field = (v = 'value') =>
  '--example\r\nContent-Disposition: form-data; name="note"\r\n\r\n' + v + '\r\n'
const cases = []
for (const [type, raw] of [
  [content, field() + file()],
  [content, file('wrong')],
  [content, file('file', 'bad', 'image/jpeg')],
  [content, file('file', '1234567')],
  [content, file() + file()],
  [content, field()],
  [content, field('toolong') + file()],
  [content, field() + field() + file()],
  ['text/plain', ''],
  ['multipart/form-data', ''],
]) {
  const data = raw + '--example--\r\n'
  const req = Object.assign(Readable.from([Buffer.from(data)]), {
    headers: { 'content-type': type },
    complete: true,
  })
  const res = Object.assign(new EventEmitter(), {
    status(n) {
      this.statusCode = n
      return this
    },
  })
  const storage = () => ({
    upload(name, stream, info) {
      stream.resume()
      return { id: info.filename }
    },
    abortUpload() {},
    deleteFile() {},
  })
  const result = await new Promise((resolve, reject) => {
    res.json = (payload) => resolve({ status: res.statusCode, payload })
    body.uploadParserFactory({ ...options, storage })(req, res, (e) =>
      e
        ? reject(e)
        : resolve({ status: 200, payload: { fields: req.body, files: req.uploads.file } }),
    )
  })
  cases.push({ type, data, result })
}
const parsed = []
const server = createServer((req, res) =>
  body.provider(req, res, (error) =>
    res.end(
      JSON.stringify(
        error
          ? { status: error.statusCode, errorKey: error.errorKey }
          : { body: req.body, raw: req.rawBody },
      ),
    ),
  ),
)
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
try {
  for (const [type, data] of [
    ['application/json', '{ "ok": true }'],
    ['application/json', 'true'],
    ['application/json', '{'],
    ['application/json; charset=latin1', '{}'],
    ['application/x-www-form-urlencoded', 'a=1&b=true&c=x+y'],
    ['application/x-www-form-urlencoded', 'dup=a&dup=b&x=%5B1%2C2%5D'],
  ]) {
    const result = await (
      await fetch('http://127.0.0.1:' + server.address().port, {
        method: 'POST',
        headers: { 'content-type': type },
        body: data,
      })
    ).json()
    parsed.push({ type, data, result })
  }
} finally {
  server.close()
}
console.log(JSON.stringify({ parsed, header, cookies, forms, sizes, cases, options }))
