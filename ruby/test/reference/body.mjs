import { Readable } from 'node:stream'
import * as api from '@molecule/api-middleware-body-parser'
import * as express from '@molecule/api-middleware-body-parser-express'
import * as hono from '@molecule/api-middleware-body-parser-hono'
const errors = []
for (const fn of [api.getBodyParser, api.createJsonParser]) {
  try {
    fn()
  } catch (e) {
    errors.push(e.message)
  }
}
const upload = api.createUploadParser({ field: 'files' })
const request = {}
upload(request, {}, (err) => errors.push(err.message))
let factories = 0
api.setUploadParserFactory(({ field }) => {
  factories++
  return (req, res, next) => {
    api.setParsedUploads(req, field, [{ id: 'one' }])
    next()
  }
})
upload(request, {}, () => {})
upload(request, {}, () => {})
api.setParsedUploads(request, 'other', [{ id: 'two' }])
const files = [
  factories,
  api.getParsedUploads(request, 'files'),
  api.getParsedUploads(request),
  api.getParsedUploads(request, 'missing'),
]
const json = 'application/json',
  form = 'application/x-www-form-urlencoded'
const rows = []
for (const [profile, adapter] of Object.entries({ express, hono })) {
  api.setJsonParserFactory(adapter.jsonParserFactory)
  for (const [type, raw, options] of [
    [json, '{"name":"你好"}'],
    [json, '[]'],
    [json, '{'],
    [json, '12'],
    [json, '12', { strict: false }],
    [json, '[]', { limit: 1 }],
    ['application/problem+json', '{"ok":true}', { type: ['application/*+json'] }],
    ['application/json; charset=utf-8', ' {} '],
    ['text/plain', 'abc'],
    ['multipart/form-data; boundary=x', 'abc'],
    [form, 'a=a+b&y=true&v=%5B1%5D&a=3'],
    [form, Array(101).fill('a=b').join('&')],
  ]) {
    const headers = { 'content-type': type, 'content-length': String(Buffer.byteLength(raw)) }
    const req =
      profile === 'hono'
        ? { fetchRequest: new Request('http://localhost', { method: 'POST', headers, body: raw }) }
        : Object.assign(Readable.from([Buffer.from(raw)]), { headers, method: 'POST' })
    api.setBodyParser(options ? api.createJsonParser(options) : adapter.provider)
    const outcome = await new Promise((resolve, reject) => {
      const res = {
        status(code) {
          this.code = code
          return this
        },
        send(body) {
          resolve([this.code, body])
        },
        json(body) {
          this.send(body)
        },
      }
      const next = (e) =>
        resolve(
          e
            ? [e.statusCode ?? null, e.errorKey ?? e.message]
            : [200, req.body, req.rawBody ?? null],
        )
      Promise.resolve(api.bodyParser(req, res, next)).catch(reject)
    })
    rows.push({ profile, type, raw, options, outcome })
  }
}
console.log(JSON.stringify({ errors, files, rows }))
