import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, base, ...cases] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
Object.assign(process.env, {
  OAUTH_GITLAB_CLIENT_ID: 'rust-client',
  OAUTH_GITLAB_CLIENT_SECRET: 'rust-secret & +',
  OAUTH_GITLAB_AUTHORIZE_URL: `${base}/oauth/authorize?keep=rust-value`,
  OAUTH_GITLAB_TOKEN_URL: `${base}/oauth/token`,
  OAUTH_GITLAB_USER_URL: `${base}/api/v4/user`,
  APP_ORIGIN: 'https://rust-app.example',
  LOG_LEVEL: 'silent',
})
const entry = pathToFileURL(module)
const { setProvider } = await import(new URL('../../api-analytics/dist/index.js', entry).href)
const telemetry = {}
setProvider({
  async track({ name, properties }) {
    assert.equal(name, 'bond.failure')
    telemetry[`${properties.operation}:${properties.errorName}`] = properties
  },
})
const { getAuthorizeUrl, verify } = await import(entry.href)
const redirectUri = 'https://rust-app.example/auth/callback?test=1&fixture=2'
const url = new URL(
  getAuthorizeUrl({ redirectUri, state: 'rust-state &', codeChallenge: 'rust-challenge' }),
)
const profile = await verify('rust-authorization + code', 'rust-verifier & +', redirectUri)
const outcomes = []
for (const code of cases) {
  try {
    outcomes.push(await verify(code))
  } catch {
    outcomes.push('error')
  }
}
let invalidState = false
try {
  getAuthorizeUrl({ state: '\ufeff' })
} catch {
  invalidState = true
}
process.stdout.write(
  JSON.stringify({
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    profile,
    outcomes,
    invalidState,
    telemetry,
  }),
)
