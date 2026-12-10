import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [, , module, fixturesPath, rustOrigin] = process.argv
const { createMockServer } = await import(pathToFileURL(module).href)
const published = await createMockServer({
  appType: 'rust-mock-contract',
  fixturesPath,
  port: 0,
  logging: false,
})
published.setState('GET /accounts/:id', { state: 'error', statusCode: 409 })

const account = '/api/accounts'
const detail = `${account}/rust-account`
const cases = [
  ['health', 'GET', '/health'],
  ['case and trailing slash', 'GET', '/HEALTH/'],
  ['HEAD health', 'HEAD', '/health'],
  ['directory list', 'GET', account],
  ['case and trailing slash match', 'GET', '/API/Accounts/'],
  ['detail override', 'GET', `${detail}?_state=success&_status=402`],
  ['create', 'POST', account],
  ['update', 'PUT', detail],
  ['patch', 'PATCH', detail],
  ['delete', 'DELETE', detail],
  ['empty beats header', 'GET', `${account}?_state=empty`, { 'X-Mock-State': 'error' }],
  [
    'duplicate falls back to header',
    'GET',
    `${account}?_state=success&_state=empty`,
    {
      'X-Mock-State': 'unauthorized',
    },
  ],
  ['Unicode state trim', 'GET', `${account}?_state=%EF%BB%BFEmPtY%C2%A0`],
  ['invalid state label', 'GET', `${account}?_state=rust-invalid`],
  ['hexadecimal status', 'GET', `${account}?_status=%200xCA%20`],
  ['reset-content status', 'GET', `${account}?_status=205`],
  ['not-modified status', 'GET', `${account}?_status=304`],
  ['preflight skips state control', 'OPTIONS', `${account}?_state=rust-invalid`],
  ['unmatched GET', 'GET', '/api/rust-missing'],
  ['unmatched DELETE', 'DELETE', '/api/rust-missing'],
  ['unmatched error ignores custom status', 'GET', '/api/rust-missing?_state=error&_status=409'],
]

async function snapshot(origin, method, path, headers) {
  const response = await fetch(`${origin}${path}`, {
    method,
    headers,
    redirect: 'manual',
    signal: AbortSignal.timeout(5000),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    contentType: response.headers.get('content-type')?.split(';', 1)[0] ?? null,
    allowOrigin: response.headers.get('access-control-allow-origin'),
    allowMethods: response.headers.get('access-control-allow-methods'),
    allowHeaders: response.headers.get('access-control-allow-headers'),
    maxAge: response.headers.get('access-control-max-age'),
    unmatched: response.headers.get('x-mock-unmatched'),
    invalidState: response.headers.get('x-mock-invalid-state'),
  }
}

try {
  const publishedOrigin = `http://127.0.0.1:${published.port}`
  const mismatches = []
  for (const [name, method, path, headers] of cases) {
    const actual = await snapshot(rustOrigin, method, path, headers)
    const expected = await snapshot(publishedOrigin, method, path, headers)
    try {
      assert.deepEqual(actual, expected)
    } catch (error) {
      mismatches.push(`${name}\n${error.message}`)
    }
  }
  assert.equal(mismatches.length, 0, mismatches.join('\n'))
  process.stdout.write(String(cases.length))
} finally {
  await published.close()
}
