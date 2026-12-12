import { createProvider } from '@molecule/api-oauth-client-generic'
import assert from 'node:assert/strict'
Date.now = () => 1800000015000
const config = {
  clientId: 'client +',
  clientSecret: 'fixture&é',
  authorizationUrl: 'https://test.example/start?client_id=before&tag=1&tag=2#link',
  redirectUri: 'https://app.example/callback?a=1',
  scopes: ['read', 'write'],
  tokenUrl: 'https://test.example/token',
  revocationUrl: 'https://test.example/end',
}
const tokens = { accessToken: 'fixture', tokenType: 'Bearer' }
const opts = {
  state: 'space +?~',
  codeChallenge: 'a*b',
  codeVerifier: 'v a',
  additionalParams: { prompt: 'consent' },
}
const cases = []
for (const auth of ['body', 'header']) {
  const provider = createProvider({ clientAuthMethod: auth })
  async function run(
    method,
    args,
    reply = {
      access_token: 'abc',
      refresh_token: 'def',
      expires_in: '12.5',
      scope: 'user',
      token_type: 'Token',
    },
    status = 200,
    type = 'application/json',
  ) {
    const text = typeof reply === 'string' ? reply : JSON.stringify(reply)
    let request
    globalThis.fetch = async (url, options) => {
      assert.equal(options.redirect, 'manual')
      request = {
        url,
        method: options.method,
        headers: Object.fromEntries(new Headers(options.headers)),
        body: options.body,
      }
      return new Response(text, { status, headers: { 'content-type': type } })
    }
    let outcome
    try {
      outcome = { result: await provider[method](...args) }
    } catch (e) {
      outcome = { error: e.message }
    }
    cases.push({ auth, method, args, text, status, type, request, outcome })
  }
  await run('getAuthorizationUrl', [config, opts])
  await run('getAuthorizationUrl', [{ ...config, scopeDelimiter: ',' }])
  for (const url of ['invalid', 'ftp://test.example', 'https://user@test.example']) {
    await run('getAuthorizationUrl', [{ ...config, authorizationUrl: url }])
    await run('request', [tokens, url])
  }
  for (const status of [200, 302, 400, 401, 503]) {
    await run('getToken', [config, 'abc+é', opts], undefined, status)
    await run('refreshToken', [config, 'abc+é'], undefined, status)
    await run('revokeToken', [config, 'abc+é'], undefined, status)
    await run(
      'request',
      [
        tokens,
        'https://api.example/items',
        { method: 'POST', headers: { 'X-Mode': 'demo' }, body: { msg: 'ü&+' } },
      ],
      { ok: true },
      status,
    )
  }
  await run('revokeToken', [{}, 'abc'])
  for (const content of [
    [],
    null,
    {},
    'invalid',
    { error: 'redacted' },
    { access_token: 'new' },
    ...[0, 3600, '', '1e2', -1, '3s', 'Infinity', 1e20].map((expires_in) => ({
      access_token: 'new',
      expires_in,
    })),
  ])
    await run('getToken', [config, 'xyz'], content)
  await run(
    'refreshToken',
    [config, 'rt'],
    'access_token=test%2B1&scope=user+read&expires_in=5',
    200,
    'application/x-www-form-urlencoded',
  )
  await run('request', [tokens, 'https://api.example/test'], 'bad json')
  await run(
    'request',
    [
      tokens,
      'https://api.example/test',
      { method: 'PUT', body: 'text', contentType: 'text/plain' },
    ],
    'hello',
    200,
    'text/plain',
  )
}
console.log(JSON.stringify(cases))
