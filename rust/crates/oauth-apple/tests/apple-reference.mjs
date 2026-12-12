import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, base, clientId, teamId, keyId, redirectUri] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
const { privateKey, rotatedToken } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
Object.assign(process.env, {
  OAUTH_APPLE_CLIENT_ID: clientId,
  OAUTH_APPLE_TEAM_ID: teamId,
  OAUTH_APPLE_KEY_ID: keyId,
  OAUTH_APPLE_PRIVATE_KEY: privateKey,
  APP_ORIGIN: redirectUri,
  LOG_LEVEL: 'silent',
})
const originalFetch = globalThis.fetch
const upstream = new Set([
  'https://appleid.apple.com/auth/token',
  'https://appleid.apple.com/auth/keys',
])
globalThis.fetch = (input, options) => {
  const target = String(input)
  assert.ok(upstream.has(target), 'Unexpected Apple OAuth endpoint')
  return originalFetch(`${base}${new URL(target).pathname}`, options)
}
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
const apple = await load('api-oauth-apple')
const state = 'rust-state &'
const codeChallenge = 'rust-unused-pkce'
const compactUrl = (value) => {
  const url = new URL(value)
  return Object.fromEntries(url.searchParams)
}
const redirects = [
  compactUrl(apple.getAuthorizeUrl({ state, codeChallenge })),
  compactUrl(apple.getAuthorizationUrl({ state, redirectUri, nonce: 'rust-nonce' })),
  compactUrl(apple.getAuthorizationUrl({ state, redirectUri, scope: 'openid' })),
  compactUrl(apple.getAuthorizationUrl({ state, redirectUri, scope: 'openid,email' })),
]
let invalidState = false
try {
  apple.getAuthorizeUrl({ state: '\ufeff' })
} catch {
  invalidState = true
}
const profiles = []
for (const code of [
  'rust-fixture-code',
  'rust-invalid-grant',
  'rust-invalid-client',
  'rust-incomplete',
]) {
  try {
    const profile = await apple.verify(code, codeChallenge)
    if (profile) {
      assert.equal(Object.hasOwn(profile.oauthData, 'access_token'), true)
      delete profile.oauthData.access_token
    }
    profiles.push(profile)
  } catch {
    profiles.push('error')
  }
}
const fresh = await apple.refreshAccessToken('rust-synthetic-refresh')
const refresh = {
  expectedAccess: fresh.access_token === 'rust-refreshed-access',
  expiresIn: fresh.expires_in,
  tokenType: fresh.token_type,
  hasIdToken: Boolean(fresh.id_token),
}
let refreshRefused = false
try {
  await apple.refreshAccessToken('rust-refused-refresh')
} catch {
  refreshRefused = true
}
const rotated = await apple.getUserInfo(rotatedToken)
const keys = await apple.getAppleJwks()
const keyIds = [...keys.keys()].sort()
const pem = apple.jwkToPem(keys.get('rust-rotated-apple-key'))
apple.resetJwksCache()
const keyIdsAfterReset = [...(await apple.getAppleJwks()).keys()].sort()
process.stdout.write(
  JSON.stringify({
    definitions: apple.oauthAppleSecretDefinitions,
    serverName: apple.serverName,
    redirects,
    invalidState,
    profiles,
    refresh,
    refreshRefused,
    rotatedSubject: rotated.sub,
    keyIds,
    keyIdsAfterReset,
    pem,
    telemetry,
  }),
)
