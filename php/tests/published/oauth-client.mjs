import { createProvider } from '@molecule/api-oauth-client-generic'
const config = {
  clientId: 'fixture',
  clientSecret: 'fixture-token',
  authorizationUrl: 'https://example.test/authorize?keep=1',
  tokenUrl: 'https://example.test/token',
  revocationUrl: 'https://example.test/revoke',
  redirectUri: 'https://client.test/return',
  scopes: ['users', 'email'],
}
const options = {
  state: 'a b',
  codeChallenge: 'example',
  codeVerifier: 'test-verifier',
  additionalParams: { prompt: 'consent' },
}
const clock = 1770000000123
Date.now = () => clock
const json = 'application/json',
  form = 'application/x-www-form-urlencoded'
const replies = [
  [
    200,
    json,
    JSON.stringify({
      access_token: 'access',
      refresh_token: 'refresh',
      scope: 'users',
      expires_in: '90',
    }),
  ],
  [200, form, 'access_token=next&token_type=Custom&expires_in=0.5'],
  [200, json, '{"name":"case"}'],
  [200, 'text/plain', 'text'],
  [204, 'text/plain', null],
  [302, json, '{}'],
  [200, json, '{"access_token":"x","expires_in":"-2"}'],
  [200, json, 'oops'],
  [200, json, '{}'],
  [200, json, '{"error":"rejected"}'],
]
const result = []
for (const method of ['body', 'header']) {
  const requests = []
  globalThis.fetch = async (url, options) => {
    const [status, type, body] = replies[requests.length]
    requests.push([
      url,
      options.method,
      options.body ?? '',
      new Headers(options.headers).get('authorization'),
      options.redirect,
    ])
    return new Response(body, { status, headers: { 'content-type': type } })
  }
  const p = createProvider({ clientAuthMethod: method })
  const url = p.getAuthorizationUrl(config, options)
  const token = await p.getToken(config, 'x + y', options)
  const refreshed = await p.refreshToken(config, 'refresh')
  const resource = 'https://example.test/resource'
  const data = await p.request(token, resource, { method: 'POST', body: { value: 'case' } })
  const text = await p.request(refreshed, resource)
  await p.revokeToken(config, 'refresh')
  const errors = []
  for (let i = 0; i < 5; i++) {
    try {
      await p.getToken(config, 'bad')
    } catch (e) {
      errors.push(e.message)
    }
  }
  for (const invalid of ['bad', 'file:///file', 'https://user@example.test/']) {
    try {
      p.getAuthorizationUrl({ ...config, authorizationUrl: invalid })
    } catch (e) {
      errors.push(e.message)
    }
  }
  result.push({ method, url, token, refreshed, data, text, requests, resource, errors })
}
console.log(JSON.stringify({ config, options, clock, replies, result }))
