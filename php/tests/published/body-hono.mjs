import { provider, jsonParserFactory } from '@molecule/api-middleware-body-parser-hono'
const cases = []
async function check(type, text, options, initial, length) {
  const headers = { 'content-type': type }
  if (length) headers['content-length'] = String(length)
  const req = {
    fetchRequest: new Request('https://example.test', { method: 'POST', headers, body: text }),
  }
  if (initial !== undefined) req.body = initial
  const result = {}
  const res = {
    status(n) {
      result.status = n
      return this
    },
    send(body) {
      result.sent = body
    },
  }
  const parse = options ? jsonParserFactory(options) : provider
  await parse(req, res, (e) => {
    result.next = e?.message ?? true
  })
  if (req.body !== undefined) result.body = req.body
  if (req.rawBody !== undefined) result.rawBody = req.rawBody
  cases.push({ type, text, options, initial, length, result })
}
for (const input of [
  '{"hello":"世界"}',
  '[]',
  'null',
  'false',
  '0',
  '"ok"',
  '',
  '{invalid',
  ' [1,2]',
  '\uFEFF{"n":2}',
]) {
  await check('Application/JSON; charset=utf-8', input)
  await check('application/json', input, { strict: false })
}
await check('application/json', '{"x":2}', undefined, { n: 1 })
await check('application/json', '{}', { limit: '1b' })
await check('application/json', '{}', { limit: '1.5 kb' }, undefined, 2000)
await check('application/vendor+json', '{"a":1}', { type: ['application/*+json', 'text/plain'] })
await check('text/plain', '1')
await check('text/plain', '[]', { type: '*/*' })
for (const text of [
  'n=1&ok=true&a.b=hello+there&items=%5B1%2C2%5D&x=old&x=4&empty=&__proto__=abc',
  '',
  Array(101).fill('key=x').join('&'),
]) {
  await check('application/x-www-form-urlencoded', text)
}
await check('application/x-www-form-urlencoded', 'a=b', undefined, undefined, 2097153)
const errors = []
for (const limit of [-1, 0, '1.2.3mb', '10xb', '1e5'])
  try {
    jsonParserFactory({ limit })
  } catch (e) {
    errors.push([limit, e.message])
  }
console.log(JSON.stringify({ cases, errors }))
