import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, base] = process.argv.slice(2)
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
const { getAuthorizeUrl, verify } = await import(pathToFileURL(module).href)
const redirectUri = 'https://rust-app.example/auth/callback?test=1&fixture=2'
const url = new URL(
  getAuthorizeUrl({ redirectUri, state: 'rust-state &', codeChallenge: 'rust-challenge' }),
)
const profile = await verify('rust-authorization + code', 'rust-verifier & +', redirectUri)
assert.equal(await verify('rust-invalid'), null)
assert.equal(await verify('rust-empty-token'), null)
for (const code of ['rust-invalid-token', 'rust-token-space', 'rust-token-unicode']) {
  await assert.rejects(verify(code), /Invalid OAuth access token/)
}
process.stdout.write(
  JSON.stringify({ path: url.pathname, query: Object.fromEntries(url.searchParams), profile }),
)
