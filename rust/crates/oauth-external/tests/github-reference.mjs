import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, base, ...codes] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
Object.assign(process.env, {
  OAUTH_GITHUB_CLIENT_ID: 'rust-github-fixture-client',
  OAUTH_GITHUB_CLIENT_SECRET: 'rust-github-fixture &+',
  OAUTH_GITHUB_AUTHORIZE_URL: `${base}/authorize?keep=rust-fixture`,
  OAUTH_GITHUB_TOKEN_URL: `${base}/token?source=rust-token`,
  OAUTH_GITHUB_USER_URL: `${base}/profile?source=rust-profile`,
  OAUTH_GITHUB_EMAILS_URL: `${base}/emails?source=rust-emails`,
  APP_ORIGIN: 'https://rust-github.example.test',
  LOG_LEVEL: 'silent',
})

const { getAuthorizeUrl, oauthGithubSecretDefinitions, serverName, verify } = await import(
  pathToFileURL(module)
)
const redirectUri = 'https://rust-github.example.test/callback?first=1&second=2'
const url = new URL(
  getAuthorizeUrl({
    redirectUri,
    state: 'rust-state &',
    codeChallenge: 'rust-pkce-challenge',
  }),
)
const outcomes = []
for (const code of codes) {
  try {
    outcomes.push(
      await verify(
        code,
        'rust-github-fixture-verifier',
        code === codes[0] ? redirectUri : undefined,
      ),
    )
  } catch {
    outcomes.push('error')
  }
}
process.stdout.write(
  JSON.stringify({
    serverName,
    definitions: oauthGithubSecretDefinitions,
    path: url.pathname,
    query: Object.fromEntries(url.searchParams),
    outcomes,
  }),
)
