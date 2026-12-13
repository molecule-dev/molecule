import { setClient } from '@molecule/api-http'
import { bond } from '@molecule/api-bond'
const quiet = () => {}
bond('logger', { debug: quiet, info: quiet, warn: quiet, error: quiet })
const results = {}
for (const key of 'github gitlab google linkedin discord slack twitter facebook'.split(' ')) {
  const provider = await import('@molecule/api-oauth-' + key)
  const prefix = 'OAUTH_' + key.toUpperCase() + '_'
  for (const k in process.env) if (k.startsWith(prefix)) delete process.env[k]
  const rows = []
  results[key] = { server: provider.serverName, rows }
  const profile = {
    id: '21',
    sub: '22',
    login: 'login',
    name: 'User',
    global_name: 'Display',
    username: 'handle',
    avatar_url: 'image',
    avatar: 'hash/1',
    profile_image_url: 'image_normal.png',
    picture: key === 'facebook' ? { data: { url: 'pic' } } : 'pic',
    bio: 'bio',
    description: 'about',
    email: 'user@example.org',
    verified: true,
    email_verified: true,
    confirmed_at: '2024-02-29T10:20:30Z',
  }
  const state = 'a +~/✦*'
  const redirectUri = 'https://example.org/cb?back=1'
  const full = { state, redirectUri, codeChallenge: 'a-b_c' }
  const env = {
    CLIENT_ID: 'test id',
    CLIENT_SECRET: 'local fixture',
    APP_ORIGIN: 'https://example.org',
  }
  for (const changes of [
    { params: { state }, env: {} },
    { params: { state: ' ' } },
    { params: full },
    { params: { state } },
    {
      params: full,
      env: { ...env, AUTHORIZE_URL: 'http://localhost:5000/login?state=old&test=1' },
    },
    { params: full, env: { ...env, AUTHORIZE_URL: 'ftp://example.org' } },
    { params: full, env: { ...env, AUTHORIZE_URL: 'https://user@example.org' } },
    {},
    {
      profile: {
        id: 'xyz',
        sub: 'xyz',
        given_name: 'First',
        family_name: 'Last',
        'https://slack.com/user_image_512': '512',
      },
      redirectUri: null,
      verifier: null,
    },
    {
      profile: {
        ...profile,
        confirmed_at: '2024-02-31T10:20:30Z',
        email_verified: 'true',
        verified: 1,
        picture: { data: { url: 'pic', is_silhouette: true } },
      },
      emails: [],
    },
    { profile: { id: 123, sub: 123 } },
    { profile: { id: ' ', sub: ' ' } },
    { token: {} },
    { token: { access_token: 'token\n' } },
    { token: { access_token: 42 } },
    { token: { ok: false, error: 'invalid_client' } },
    { profile: { ...profile, ok: false } },
    { failure: 0, error: 'invalid_grant', status: 400 },
    { failure: 0, error: { type: 'OAuthException', code: 100, error_subcode: 36007 }, status: 400 },
    { failure: 1, status: 500 },
    { failure: 2, status: 403 },
    { failure: 0, status: 503 },
    { env: { ...env, CLIENT_SECRET: '' } },
    {
      env: {
        ...env,
        TOKEN_URL: 'https://example.org/token',
        USER_URL: 'https://example.org/user?x=1',
        EMAILS_URL: 'https://example.org/emails',
      },
    },
  ]) {
    const input = {
      env,
      profile,
      redirectUri,
      verifier: 'verifier-x',
      token: { access_token: 'local-token' },
      emails: [
        { email: 'a', verified: true },
        { email: 'ignored', primary: true },
        { email: 'private', verified: true, primary: true },
      ],
      ...changes,
    }
    for (const k in process.env) if (k.startsWith(prefix)) delete process.env[k]
    for (const [k, v] of Object.entries(input.env))
      process.env[k === 'APP_ORIGIN' ? k : prefix + k] = v
    const calls = []
    function call(url, options) {
      const i = calls.length
      calls.push({ url, ...options })
      if (i === input.failure)
        throw Object.assign(new Error('failure local+fixture fixture-code'), {
          response: { status: input.status, data: { error: input.error } },
        })
      return {
        data: [
          input.token,
          key === 'twitter' ? { data: input.profile } : input.profile,
          input.emails,
        ][i],
      }
    }
    setClient({
      post: async (url, body, options) => call(url, { method: 'POST', body, ...options }),
      get: async (url, options) => call(url, { method: 'GET', ...options }),
    })
    let outcome
    try {
      outcome = {
        value: input.params
          ? provider.getAuthorizeUrl(input.params)
          : await provider.verify(
              'fixture-code',
              input.verifier ?? undefined,
              input.redirectUri ?? undefined,
            ),
      }
    } catch (e) {
      outcome = { error: e.message, status: e.status }
    }
    rows.push({ input, calls, outcome })
  }
}
console.log(JSON.stringify(results))
