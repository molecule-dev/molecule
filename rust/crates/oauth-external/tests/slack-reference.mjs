import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, base] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
Object.assign(process.env, {
  OAUTH_SLACK_CLIENT_ID: 'rust-slack-fixture-client',
  OAUTH_SLACK_CLIENT_SECRET: 'rust-slack-fixture &+',
  OAUTH_SLACK_AUTHORIZE_URL: `${base}/authorize?keep=rust-fixture`,
  OAUTH_SLACK_TOKEN_URL: `${base}/token`,
  OAUTH_SLACK_USER_URL: `${base}/profile`,
  APP_ORIGIN: 'https://rust-slack.example.test',
  LOG_LEVEL: 'silent',
})
const entry = pathToFileURL(module)
const { setProvider } = await import(new URL('../../api-analytics/dist/index.js', entry))
const telemetry = {}
setProvider({
  async track({ name, properties }) {
    assert.equal(name, 'bond.failure')
    telemetry[`${properties.operation}:${properties.errorName}`] = properties
  },
})
const { getAuthorizeUrl, verify } = await import(entry)
const redirectUri = 'https://rust-slack.example.test/callback?first=1&second=2'
const url = new URL(
  getAuthorizeUrl({
    redirectUri,
    state: 'rust-state &',
    codeChallenge: 'rust-pkce-challenge',
  }),
)
const outcomes = []
for (const code of [
  'rust-profile',
  'rust-fallback',
  'rust-grant-200',
  'rust-grant-400',
  'rust-invalid-client',
  'rust-bearer-space',
  'rust-missing-token',
  'rust-missing-sub',
  'rust-rejected-profile',
  'rust-limited-profile',
  'rust-redirect',
]) {
  try {
    outcomes.push(
      await verify(
        code,
        'rust-slack-pkce-verifier-0123456789ABCDEFG',
        code === 'rust-profile' ? redirectUri : undefined,
      ),
    )
  } catch (error) {
    outcomes.push(
      error.message.startsWith('Slack OAuth configuration rejected') ? 'configuration' : 'error',
    )
  }
}
process.stdout.write(
  JSON.stringify({
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    outcomes,
    telemetry,
  }),
)
