import transport from 'axios'
import * as http from '@molecule/api-http'
import { fetchClient } from '@molecule/api-http-fetch'
import { createClient } from '@molecule/api-http-axios'
const fixtures = [
  [
    'get',
    '/items?fixed=1',
    { baseURL: 'https://example.test', params: { limit: 3, q: 'one two', enabled: false } },
  ],
  ['post', 'https://example.test/items', { value: 1 }, { headers: { 'X-Test': 'yes' } }],
  [
    'put',
    'https://example.test/items',
    'plain',
    { responseType: 'text', headers: { 'content-type': 'text/plain' } },
  ],
  ['patch', 'https://example.test/items', { text: 'ok' }, { redirect: 'manual' }],
  ['delete', 'https://example.test/items', { body: { id: 42 } }],
  ['request', 'https://example.test/empty', { method: 'GET' }],
  [
    'post',
    'https://example.test/missing',
    { data: 'fixture' },
    { headers: { authorization: 'example', 'X-Request': 'id' } },
  ],
]
const result = {}
let fixture
globalThis.fetch = async (url, options) => {
  fixture.wire = {
    url,
    method: options.method,
    body: options.body,
    headers: options.headers,
    redirect: options.redirect,
  }
  return new Response(fixture.payload, {
    status: fixture.status,
    statusText: fixture.statusText,
    headers: fixture.headers,
  })
}
const instance = {
  async request(config) {
    fixture.wire = {
      url: transport.getUri(config),
      method: config.method,
      body: config.data,
      headers: config.headers,
      params: config.params,
      maxRedirects: config.maxRedirects,
    }
    const response = {
      data: config.responseType === 'text' ? fixture.payload : JSON.parse(fixture.payload),
      status: fixture.status,
      statusText: fixture.statusText,
      headers: fixture.headers,
    }
    if (response.status === 404)
      throw Object.assign(Error('Request failed with status code 404'), {
        code: 'ERR_BAD_REQUEST',
        response,
      })
    return response
  },
}
const axios = createClient({ instance })
const remove = axios.addRequestInterceptor((opts) => ({
  ...opts,
  headers: { ...opts.headers, 'X-Before': '1' },
}))
axios.addResponseInterceptor((response) => ({ ...response, processed: true }))
axios.addErrorInterceptor((error) => {
  error.message = 'handled: ' + error.message
  return error
})
for (const [kind, client] of Object.entries({
  default: http.getClient(),
  fetch: fetchClient,
  axios,
})) {
  const cases = []
  for (const [method, url, ...args] of fixtures) {
    if (kind === 'axios' && method === 'patch') remove()
    const status = url.endsWith('empty') ? 204 : url.endsWith('missing') ? 404 : 200
    const statusText = { 200: 'OK', 204: 'No Content', 404: 'Not Found' }[status]
    const payload = status === 204 ? null : JSON.stringify({ result: status === 200 })
    fixture = {
      method,
      url,
      args,
      status,
      statusText,
      payload,
      headers: { 'content-type': 'application/json', 'x-test': 'yes' },
    }
    try {
      fixture.response = await client[method](url, ...args)
    } catch (e) {
      fixture.error = { message: e.message, code: e.code, request: e.request, response: e.response }
    }
    cases.push(fixture)
  }
  result[kind] = cases
}
console.log(JSON.stringify(result))
