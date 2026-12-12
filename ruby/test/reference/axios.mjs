import { createClient } from '@molecule/api-http-axios'
const baseURL = process.argv[2]
const trace = []
const c = createClient({ baseURL, headers: { 'X-Test': 'default' } })
const stop = c.addRequestInterceptor((options) => ({
  ...options,
  headers: { ...options.headers, 'X-Test': 'over' },
}))
const clear = c.addResponseInterceptor((response) => ({ ...response, modified: true }))
const off = c.addErrorInterceptor((error) => {
  trace.push(error.message)
  return error
})
async function capture(promise) {
  try {
    trace.push(await promise)
  } catch (e) {
    if (!e.code) throw e
    trace.push([e.message, e.code, e.isAborted, e.isTimeout, e.request, e.response ?? null])
  }
}
await capture(c.get('/path', { params: { foo: 'a b' } }))
await capture(c.post('/fail', { sample: true }, { headers: { Authorization: 'sample' } }))
stop()
stop()
clear()
off()
await capture(c.put('/data', { more: 'data' }))
await capture(c.patch('/data', 'hello'))
await capture(c.delete('/empty'))
await capture(c.request('/message', { responseType: 'text' }))
await capture(c.get('/move', { redirect: 'manual' }))
await capture(c.create({ headers: { 'X-Test': 'child' } }).get('/child'))
await capture(c.get('/slow', { timeout: 70 }))
const instance = {
  async request(config) {
    return {
      status: 200,
      statusText: 'OK',
      headers: { multi: ['one', 'two'], discard: 42 },
      data: config,
    }
  },
}
await capture(
  createClient({ instance }).post(
    '/custom',
    { ok: true },
    { credentials: 'include', redirect: 'error' },
  ),
)
console.log(JSON.stringify(trace))
