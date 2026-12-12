import { readFileSync } from 'node:fs'
import { fetchClient } from '@molecule/api-http-fetch'
import { createClient } from '@molecule/api-http-axios'
const baseURL = readFileSync(0, 'utf8')
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(baseURL)) throw Error('expected loopback')
process.env.NO_PROXY = '127.0.0.1'
const traces = []
for (const axios of [false, true]) {
  const client = axios ? createClient() : fetchClient
  const rows = []
  let calls = []
  const remove = axios
    ? [
        client.addRequestInterceptor(async (opts) => {
          calls.push('request')
          return { ...opts, headers: { ...opts.headers, 'X-Added': 'fixture' } }
        }),
        client.addResponseInterceptor(async (r) => {
          calls.push('response')
          return { ...r, data: { wrapped: r.data } }
        }),
        client.addErrorInterceptor(async (e) => {
          calls.push('error')
          return e
        }),
      ]
    : []
  for (const [path, opts] of [
    ['/echo', {}],
    ['/echo?x=b', { params: { 'a/b': "a &!'", num: 3, ok: true } }],
    ['/echo', { method: 'POST', body: { a: '<&>' } }],
    ['/echo', { method: 'PUT', body: [1, 2], headers: { 'content-type': 'application/custom' } }],
    ['/echo', { method: 'PATCH', body: 'text', headers: { 'Content-Type': 'text/plain' } }],
    ['/echo', { method: 'DELETE', body: { ok: false } }],
    ['/echo', { method: 'POST', body: 3, headers: { 'Content-Type': 'application/json' } }],
    ['/empty', {}],
    ['/plain', { responseType: 'text' }],
    ['/echo', { redirect: 'manual' }],
    ['/redirect', { redirect: 'manual' }],
    ['/redirect', { redirect: 'follow' }],
    ['/redirect', { redirect: 'error' }],
    [
      '/bad',
      {
        method: 'POST',
        headers: { aUtHoRiZaTiOn: 'fixture', 'x-test': 'yes' },
        body: { data: 'probe' },
      },
    ],
    ['/fail', {}],
    ['/timeout', { timeout: 40 }],
    ['/echo', { params: { space: 'a b', more: '~*$', empty: null } }],
    ['/binary', { responseType: 'arraybuffer' }],
    ['/invalid', {}],
    ['/echo', {}],
  ]) {
    if (path === '/binary') for (const eject of remove) eject()
    const options = { ...opts, baseURL }
    calls = []
    const record = { axios, path, options }
    try {
      const result = await client.request(path, options)
      if (path === '/binary') result.data = Buffer.from(result.data).toString('base64')
      record.result = result
    } catch (e) {
      if (e.name === 'AbortError' || e.name === 'SyntaxError') record.error = e.name
      else if (!axios && e.message === 'fetch failed') record.error = e.message
      else
        record.error = {
          message: e.message,
          request: e.request,
          response: e.response,
          code: e.code,
          isAborted: e.isAborted,
          isTimeout: e.isTimeout,
        }
    }
    record.calls = calls
    rows.push(record)
  }
  traces.push(...rows)
}
console.log(JSON.stringify(traces))
