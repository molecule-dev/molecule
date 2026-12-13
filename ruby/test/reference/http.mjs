import * as api from '@molecule/api-http'
import { fetchClient } from '@molecule/api-http-fetch'
const baseURL = process.argv[2]
const operations = [
  ['get', '/path?key=value', { params: { a: 'x ~&', num: 5 }, headers: { 'X-Test': 'abc' } }],
  ['post', '/data', { foo: 123 }, {}],
  ['put', '/data', 'hello', {}],
  ['patch', '/data', [1, 2], { headers: { 'content-type': 'application/patch+json' } }],
  ['del', '/data', { body: { id: 5 } }],
  ['request', '/fail', { method: 'GET' }],
  ['get', '/empty', {}],
  ['get', '/message', { responseType: 'text' }],
  ['get', '/move', {}],
  ['get', '/move', { redirect: 'manual' }],
  ['get', '/message', {}],
]
const traces = []
for (const client of [null, fetchClient]) {
  if (client) api.setClient(client)
  const trace = []
  for (const [method, path, ...args] of operations) {
    const options = { ...args.at(-1), baseURL }
    try {
      trace.push(await api[method](path, ...args.slice(0, -1), options))
    } catch (error) {
      if (!error.response && !(error instanceof SyntaxError)) throw error
      trace.push(error.response ? [error.message, error.response] : 'invalid')
    }
  }
  traces.push({ bonded: api.hasClient(), trace })
}
console.log(JSON.stringify({ operations, traces }))
