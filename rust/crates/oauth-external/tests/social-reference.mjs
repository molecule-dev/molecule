import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [modules, base, provider, ...cases] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
assert.ok(['discord', 'facebook', 'google', 'linkedin', 'twitter'].includes(provider))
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

const prefix = `OAUTH_${provider.toUpperCase()}`
const callback = 'https://rust-app.example/oauth?from=profile'
const profileQuery = provider === 'facebook' ? '?fields=id,name,email,picture.type(large)' : ''
const parameters = {
  redirectUri: callback,
  state: 'rust-state &',
  codeChallenge: 'rust-challenge',
  codeChallengeMethod: 'S256',
}
Object.assign(process.env, {
  [`${prefix}_CLIENT_ID`]: 'rust-client',
  [`${prefix}_CLIENT_SECRET`]: 'rust-example-only=&',
  [`${prefix}_AUTHORIZE_URL`]: `${base}${provider}/authenticate?extra=fixture&client_id=bad`,
  [`${prefix}_TOKEN_URL`]: `${base}${provider}/token`,
  [`${prefix}_USER_URL`]: `${base}${provider}/profile${profileQuery}`,
  APP_ORIGIN: callback,
  LOG_LEVEL: 'silent',
})
const entry = await load(`api-oauth-${provider}`)
const { getAuthorizeUrl, verify, serverName } = entry
const definitions = Object.entries(entry).find(([name]) => name.endsWith('SecretDefinitions'))[1]
const url = new URL(getAuthorizeUrl(parameters))
let invalidState = false
try {
  getAuthorizeUrl({ ...parameters, state: '\ufeff' })
} catch {
  invalidState = true
}
const outcomes = []
for (const code of cases) {
  try {
    outcomes.push(
      await verify(
        code,
        'rust-pkce-with-plus+ampersand&',
        code === 'rust-valid' ? callback : undefined,
      ),
    )
  } catch {
    outcomes.push('error')
  }
}
const requestTelemetry = { ...telemetry }
delete process.env[`${prefix}_CLIENT_ID`]
delete process.env[`${prefix}_CLIENT_SECRET`]
const missingAuthorization = getAuthorizeUrl(parameters)
let missingConfiguration = false
try {
  await verify(cases[0])
} catch {
  missingConfiguration = true
}
process.stdout.write(
  JSON.stringify({
    serverName,
    definitions,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    outcomes,
    telemetry: requestTelemetry,
    missingAuthorization,
    invalidState,
    missingConfiguration,
  }),
)
