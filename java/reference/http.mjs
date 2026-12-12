import * as http from '@molecule/api-http'
const baseURL = process.argv[2]
const out = [http.hasClient()]
for (const [method, path, body, options] of [
  ['get', '/echo?tag=1', null, { params: { q: 'snow ☃!~', p: 5 } }],
  ['post', '/echo', { msg: 'hello' }],
  ['put', '/echo', 'hello'],
  ['patch', '/echo', [1, 2], { headers: { 'content-type': 'application/patch+json' } }],
  ['del', '/echo'],
  ['request', '/plain'],
  ['get', '/plain', null, { responseType: 'text' }],
  ['get', '/empty'],
  ['get', '/error'],
  ['get', '/redirect'],
  ['get', '/redirect', null, { redirect: 'manual' }],
  ['get', '/slow', null, { timeout: 60 }],
]) {
  const args = [path]
  if (body != null) args.push(body)
  args.push({ baseURL, ...options })
  try {
    const r = await http[method](...args)
    out.push([r.status, r.statusText, r.headers['x-custom'], r.data, r.request.url])
  } catch (e) {
    if (!e.request) throw new Error(method + path, { cause: e })
    out.push([e.message, !!e.isTimeout, e.request.url, e.response?.data])
  }
}
http.setClient({ request: async (url, options) => ({ url, options }) })
out.push(http.hasClient(), await http.request('/bond', { method: 'HEAD' }))
console.log(JSON.stringify(out))
