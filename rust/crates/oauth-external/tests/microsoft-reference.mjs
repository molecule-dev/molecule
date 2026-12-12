import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, base, tenant, otherTenant, personalTenant] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
const originalFetch = globalThis.fetch
const discovery = `https://login.microsoftonline.com/${tenant}/discovery/v2.0/keys`
const upstream = new Map([
  [`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, 'token'],
  [discovery, 'jwks'],
  ['https://graph.microsoft.com/v1.0/me', 'profile'],
])
globalThis.fetch = (input, options) => {
  const path = upstream.get(String(input))
  assert.ok(path, 'Unexpected OAuth endpoint')
  return originalFetch(`${base}microsoft/${path}`, options)
}
const callback = 'https://rust-app.example/oauth?from=profile'
const verifier = 'rust-pkce-with-plus+ampersand&'
Object.assign(process.env, {
  OAUTH_MICROSOFT_TENANT_ID: tenant,
  OAUTH_MICROSOFT_CLIENT_ID: 'rust-client',
  OAUTH_MICROSOFT_CLIENT_SECRET: 'rust-example-only=&',
  APP_ORIGIN: callback,
  LOG_LEVEL: 'silent',
})
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist', 'index.js')))
const { setClient } = await load('api-http')
const { fetchClient } = await load('api-http-fetch')
setClient(fetchClient)
const { setProvider } = await load('api-analytics')
const telemetry = {}
setProvider({
  async track({ name, properties }) {
    assert.equal(name, 'bond.failure')
    telemetry[`${properties.operation}:${properties.errorName}`] = properties
  },
})
const {
  allowedIssuers,
  clearJwksCache,
  getAuthorizeUrl,
  oauthMicrosoftSecretDefinitions,
  provider,
  verify,
} = await load('api-oauth-microsoft')
const url = new URL(
  getAuthorizeUrl({
    redirectUri: callback,
    state: 'rust-state &',
    codeChallenge: 'rust-challenge',
  }),
)
const token = await provider.exchangeCodeForTokens('rust-valid', callback, verifier)
const refreshed = await provider.refreshAccessToken('rust-refresh-original')
let refreshRefused = false
try {
  await provider.refreshAccessToken('rust-refresh-refused')
} catch {
  refreshRefused = true
}
const outcomes = []
for (const code of [
  'rust-valid',
  'rust-bad-grant',
  'rust-no-token',
  'rust-no-identity',
  'rust-rejected-profile',
  'rust-bad-client',
]) {
  try {
    outcomes.push(await verify(code, verifier))
  } catch {
    outcomes.push('error')
  }
}
const idToken = (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join('')
const claims = await provider.verifyIdToken(idToken)
assert.deepEqual(await provider.verifyIdToken(idToken), claims)
clearJwksCache()
assert.deepEqual(await provider.verifyIdToken(idToken), claims)
async function rejected(token) {
  try {
    await provider.verifyIdToken(token)
    return false
  } catch {
    return true
  }
}
const jwksFailures = [await rejected('rust-malformed')]
for (const path of ['jwks-unavailable', 'jwks-empty']) {
  clearJwksCache()
  upstream.set(discovery, path)
  jwksFailures.push(await rejected(idToken))
}
assert.deepEqual(jwksFailures, [true, true, true])
const { sub, iss, aud, tid, name } = claims
const issuers = [
  allowedIssuers(tenant, otherTenant),
  allowedIssuers('common', tenant),
  allowedIssuers('organizations', personalTenant),
  allowedIssuers('consumers', personalTenant),
]
process.stdout.write(
  JSON.stringify({
    definitions: oauthMicrosoftSecretDefinitions,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    token,
    refreshed,
    refreshRefused,
    outcomes,
    telemetry,
    issuers,
    jwksFailures,
    claims: { sub, iss, aud, tid, name },
  }),
)
