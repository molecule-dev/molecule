import { text as readStdin } from 'node:stream/consumers'
import http from 'node:http'
import { once } from 'node:events'
import { fetchClient } from '@molecule/api-http-fetch'
import { createClient } from '@molecule/api-http-axios'

const baseURL = await readStdin(process.stdin)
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
    ['/invalid', { responseType: 'json' }],
    ['/echo', { method: 'POST', body: null }],
    ['/echo', { method: 'POST', body: false }],
    ['/echo', { method: 'POST', body: '' }],
    ['/echo', { params: undefined }],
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

// Extended contract checks
const extras = {}

// 1. Verb helpers on both clients
extras.verbs = {}
for (const [name, c] of [
  ['fetch', fetchClient],
  ['axios', createClient({ baseURL })],
]) {
  const opts = name === 'fetch' ? { baseURL } : {}
  extras.verbs[name] = {
    get: (await c.get('/echo', opts)).data,
    post: (await c.post('/echo', { v: 1 }, opts)).data,
    put: (await c.put('/echo', { v: 2 }, opts)).data,
    patch: (await c.patch('/echo', { v: 3 }, opts)).data,
    delete: (await c.delete('/echo', opts)).data,
  }
}

// 2. Fetch blob
{
  const fBlob = await fetchClient.request('/binary', { baseURL, responseType: 'blob' })
  extras.fetchBlobBase64 = Buffer.from(await fBlob.data.arrayBuffer()).toString('base64')
}

// 3. Fetch case-insensitive GET/HEAD with body rejection
extras.fetchGetHeadBody = []
for (const method of ['get', 'GET', 'head', 'HEAD']) {
  try {
    await fetchClient.request('/echo', { baseURL, method, body: 'x' })
    extras.fetchGetHeadBody.push({ method, ok: true })
  } catch (e) {
    extras.fetchGetHeadBody.push({ method, message: e.message })
  }
}

// 4. Axios create(defaults) + overrides + interceptor isolation + chained interceptors & error transformation
{
  const parent = createClient({ baseURL, headers: { 'X-Added': 'from-parent' } })
  const order = []
  parent.addRequestInterceptor((o) => {
    order.push('parent-req')
    return o
  })
  const child = parent.create({ headers: { 'X-Added': 'from-child' } })
  const childOrder = []
  child.addRequestInterceptor((o) => {
    childOrder.push('c-req-1')
    return { ...o, headers: { ...o.headers, 'X-Added': 'chain-1' } }
  })
  child.addRequestInterceptor((o) => {
    childOrder.push('c-req-2')
    return { ...o, headers: { ...o.headers, 'X-Added': o.headers['X-Added'] + '+chain-2' } }
  })
  child.addResponseInterceptor((r) => {
    childOrder.push('c-res-1')
    return { ...r, data: { step1: r.data } }
  })
  child.addResponseInterceptor((r) => {
    childOrder.push('c-res-2')
    return { ...r, data: { step2: r.data } }
  })
  child.addErrorInterceptor((e) => {
    childOrder.push('c-err-1')
    return Object.assign(e, { message: 'transformed:' + e.message })
  })
  const childOk = await child.get('/echo')
  let childErrMsg = null
  try {
    await child.get('/bad')
  } catch (e) {
    childErrMsg = e.message
  }
  const isolatedChild = parent.create({})
  const isolatedRes = await isolatedChild.get('/echo')
  extras.createAndChains = {
    parentOrder: order,
    childOrder,
    childData: childOk.data,
    childErrMsg,
    isolatedAdded: isolatedRes.data.added,
  }
}

// 5. CancellationToken / AbortSignal: axios ERR_CANCELED + fetch AbortError + fetch timeout suppressed when signal passed
{
  const ax = createClient({ baseURL })
  const ac1 = new AbortController()
  setTimeout(() => ac1.abort(), 30)
  let axAbort
  try {
    await ax.request('/timeout', { signal: ac1.signal })
  } catch (e) {
    axAbort = { message: e.message, code: e.code, isAborted: e.isAborted, isTimeout: e.isTimeout }
  }

  const ac2 = new AbortController()
  setTimeout(() => ac2.abort(), 30)
  let fetchAbort
  try {
    await fetchClient.request('/timeout', { baseURL, signal: ac2.signal })
  } catch (e) {
    fetchAbort = e.name
  }

  // Fetch timeout (20ms) is suppressed when caller supplies a signal (which does not abort)
  const ac3 = new AbortController()
  const slowOk = await fetchClient.request('/slow', { baseURL, timeout: 20, signal: ac3.signal })
  extras.abortAndSignal = { axAbort, fetchAbort, fetchSlowWithSignalStatus: slowOk.status }
}

// 6. Connection refused
{
  const closed = http.createServer()
  closed.listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const closedPort = closed.address().port
  closed.close()
  await once(closed, 'close')
  const ax = createClient()
  let axRefused
  try {
    await ax.request('http://127.0.0.1:' + closedPort + '/x')
  } catch (e) {
    axRefused = { code: e.code, isAborted: e.isAborted, isTimeout: e.isTimeout }
  }
  let fetchRefused
  try {
    await fetchClient.request('http://127.0.0.1:' + closedPort + '/x')
  } catch (e) {
    fetchRefused = e.message
  }
  extras.connRefused = { axRefused, fetchRefused }
}

console.log(JSON.stringify({ traces, extras }))
