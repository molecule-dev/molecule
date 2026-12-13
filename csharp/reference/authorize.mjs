import { handlers } from '@molecule/api-resource-user'
import { bond } from '@molecule/api-bond'
import { setProvider, simpleProvider, addTranslations } from '@molecule/api-i18n'
import { en } from '@molecule/api-locales-user'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
setProvider(simpleProvider)
addTranslations('en', en)
process.env.APP_ORIGIN = 'https://app.example'
process.env.NODE_ENV = 'development'
delete process.env.MOL_CROSS_SITE_COOKIES
bond('config', { get: (key, fallback) => process.env[key] ?? fallback })
const rows = [],
  paths = []
const names = 'apple discord facebook github gitlab google linkedin microsoft slack twitter'.split(
  ' ',
)
const args = {
  state: 'demo+1',
  redirectUri: 'https://app.example/start',
  codeChallenge: 'demo_challenge',
}
for (const name of names) {
  const prefix = 'OAUTH_' + name.toUpperCase() + '_'
  const configured = {
    APP_ORIGIN: process.env.APP_ORIGIN,
    [prefix + 'CLIENT_ID']: 'client +',
    [prefix + 'TENANT_ID']: 'example',
  }
  const { getAuthorizeUrl } = await import('@molecule/api-oauth-' + name)
  for (const [input, config] of [
    [args, {}],
    [args, configured],
    [{ state: 'demo' }, configured],
    [{ state: 'demo' }, { ...configured, APP_ORIGIN: '' }],
    [{ ...args, state: ' ' }, configured],
    [
      { ...args, codeChallengeMethod: 'plain' },
      { ...configured, [prefix + 'AUTHORIZE_URL']: 'https://demo.example/?a=1&client_id=old' },
    ],
    [args, { ...configured, [prefix + 'AUTHORIZE_URL']: 'ftp://example.org' }],
    [args, { ...configured, [prefix + 'AUTHORIZE_URL']: 'ftp://user@example.org' }],
    [args, { ...configured, [prefix + 'AUTHORIZE_URL']: 'https://foo@example.org' }],
    [args, { ...configured, [prefix + 'AUTHORIZE_URL']: 'not a url' }],
    [args, { ...configured, [prefix + 'TENANT_ID']: '' }],
    [args, { ...configured, [prefix + 'TENANT_ID']: 'org(1)!' }],
  ]) {
    for (const suffix of ['CLIENT_ID', 'AUTHORIZE_URL', 'TENANT_ID'])
      delete process.env[prefix + suffix]
    process.env.APP_ORIGIN = 'https://app.example'
    Object.assign(process.env, config)
    let outcome
    try {
      outcome = { url: getAuthorizeUrl(input) }
    } catch (error) {
      outcome = { error: error.message }
    }
    rows.push({ name, input, config, outcome })
  }
  process.env.APP_ORIGIN = 'https://app.example'
  process.env[prefix + 'TENANT_ID'] = 'example'
  delete process.env[prefix + 'AUTHORIZE_URL']
  bond('oauth', name, { getAuthorizeUrl })
}
delete process.env.OAUTH_SLACK_CLIENT_ID
for (const provider of [...names, 'other']) {
  for (const redirect_to of provider === 'google'
    ? ['/app?x=1', 'https://outside.example', '//evil.example', '/a\\b', '']
    : ['/login']) {
    const cookies = {}
    const response = await handlers.oauthAuthorize()(
      { params: { provider }, query: { redirect_to } },
      {
        cookie: (key, value, options) => {
          cookies[key] = { value, options }
        },
      },
    )
    if (response.headers) {
      const location = new URL(response.headers.Location)
      assert.equal(location.searchParams.get('state'), cookies.oauth_state.value)
      location.searchParams.set('state', 'STATE')
      if (location.searchParams.has('code_challenge')) {
        assert.equal(
          location.searchParams.get('code_challenge'),
          createHash('sha256').update(cookies.oauth_verifier.value).digest('base64url'),
        )
        location.searchParams.set('code_challenge', 'CHALLENGE')
      }
      response.headers.Location = location.toString()
    }
    if (cookies.oauth_state) {
      cookies.oauth_state.value = 'STATE'
      cookies.oauth_verifier.value = 'VERIFIER'
    }
    paths.push({ provider, redirect_to, cookies, response })
  }
}
console.log(JSON.stringify({ rows, paths }))
