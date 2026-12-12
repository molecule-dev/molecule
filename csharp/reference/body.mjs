import { Readable } from 'node:stream'
import * as hono from '@molecule/api-middleware-body-parser-hono'
import * as express from '@molecule/api-middleware-body-parser-express'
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
console.log(JSON.stringify(rows))
