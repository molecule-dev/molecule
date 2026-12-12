import * as http from '@molecule/api-http'
const traces = []
const before = http.hasClient()
const baseURL = 'https://fixture.invalid'
for (const [method, url, body, options, status, statusText, content] of [
  [
    'get',
    '/a?x=b',
    null,
    { params: { 'a/b': "a &!'", num: 3, ok: true } },
    200,
    'OK',
    '{"ok":true}',
  ],
  ['post', '/b', { a: '<&>' }, { redirect: 'manual' }, 201, 'Created', '[1,2]'],
  [
    'put',
    '/c',
    [3],
    { headers: { 'content-type': 'application/custom' } },
    204,
    'No Content',
    null,
  ],
  [
    'patch',
    '/d',
    'test',
    { responseType: 'text', headers: { 'Content-Type': 'text/plain' } },
    200,
    'OK',
    'plain',
  ],
  ['del', '/e', null, {}, 200, 'OK', 'bad json'],
  ['request', '/f', null, { method: 'HEAD' }, 200, 'OK', ''],
  ['request', '/g', null, {}, 409, 'Conflict', '{"error":"conflict"}'],
  ['get', '/h', null, { timeout: 30 }, 0, '', ''],
]) {
  Object.assign(options, { baseURL })
  const trace = { method, url, body, options, status, statusText, content }
  globalThis.fetch = async (target, init) => {
    const headers = new Headers(init.headers)
    trace.sent = {
      target,
      method: init.method,
      body: init.body ?? null,
      type: headers.get('content-type'),
      manual: init.redirect === 'manual',
    }
    if (!status)
      return new Promise((_, reject) =>
        init.signal.addEventListener('abort', () =>
          reject(new DOMException('timeout', 'AbortError')),
        ),
      )
    return new Response(content, {
      status,
      statusText,
      headers: {
        'x-test': 'yes',
        'content-length': String(content?.length ?? 0),
        'content-type': 'application/json',
      },
    })
  }
  try {
    trace.result = await http[method](url, ...(body === null ? [] : [body]), options)
  } catch (e) {
    trace.result = {
      message: e.message,
      timeout: e.isTimeout ?? false,
      request: e.request,
      response: e.response ?? null,
    }
  }
  traces.push(trace)
}
http.setClient({ request: async (url) => url })
console.log(
  JSON.stringify({ before, traces, after: http.hasClient(), replaced: await http.request('/new') }),
)
