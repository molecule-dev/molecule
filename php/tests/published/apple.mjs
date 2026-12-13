import { generateKeyPairSync, sign } from 'node:crypto'
import { setClient } from '@molecule/api-http'
import * as apple from '@molecule/api-oauth-apple'
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const config = { CLIENT_ID: 'client', TEAM_ID: 'team', KEY_ID: 'kid' }
for (const [key, value] of Object.entries(config)) process.env['OAUTH_APPLE_' + key] = value
process.env.OAUTH_APPLE_PRIVATE_KEY = ec.privateKey.export({ type: 'pkcs8', format: 'pem' })
const now = Math.floor(Date.now() / 1000)
const make = (patch) => {
  const input = [
    { kid: 'key', alg: 'RS256' },
    {
      sub: 'apple-id',
      iss: 'https://appleid.apple.com',
      aud: 'client',
      iat: now,
      exp: now + 3600,
      ...patch,
    },
  ]
    .map((v) => Buffer.from(JSON.stringify(v)).toString('base64url'))
    .join('.')
  return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url')
}
const keys = {
  keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'key', alg: 'RS256', use: 'sig' }],
}
const email = 'relay@example.test'
const replies = [
  [200, { access_token: 'fixture', id_token: make({ email, email_verified: 'true' }) }],
  [200, keys],
  [200, { access_token: 'fixture', id_token: make({ email, email_verified: 'false' }) }],
  [200, { access_token: 'fixture', id_token: make({ email_verified: true }) }],
  [400, { error: 'invalid_grant' }],
  [200, { access_token: 'fresh' }],
]
const requests = []
async function request(url, body, opts) {
  const [status, data] = replies[requests.length]
  const params = new URLSearchParams(body)
  const jwt = params.get('client_secret')
  let claims
  if (jwt) {
    claims = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url'))
    claims.lifetime = claims.exp - claims.iat
    delete claims.exp
    delete claims.iat
    params.delete('client_secret')
  }
  requests.push({
    url,
    body: params.toString(),
    claims,
    redirect: opts.redirect,
    timeout: opts.timeout,
  })
  if (status !== 200) throw Object.assign(new Error('rejected'), { response: { status, data } })
  return { status, data }
}
setClient({ get: (url, options) => request(url, '', options), post: request })
const options = { state: 'nonce 12', redirectUri: 'https://example.test/callback', nonce: 'salt' }
const url = apple.getAuthorizeUrl(options)
const authorize = [
  options,
  { ...options, scope: 'openid' },
  { ...options, responseMode: 'fragment' },
].map((input) => [input, apple.getAuthorizationUrl(input)])
const results = []
for (const code of ['yes', 'unverified', 'missing', 'invalid'])
  results.push(await apple.verify(code, undefined, options.redirectUri))
const refresh = await apple.refreshAccessToken('refresh')
const rejected = []
for (const patch of [
  { exp: now - 5 },
  { iat: null },
  { nbf: now + 3600 },
  { sub: ' ' },
  { aud: 'other' },
  { iss: 'https://invalid.test/' },
]) {
  const token = make(patch)
  try {
    await apple.verifyIdToken(token)
  } catch {
    rejected.push(token)
  }
}
console.log(
  JSON.stringify({
    config,
    options,
    url,
    authorize,
    results,
    refresh,
    rejected,
    replies,
    requests,
  }),
)
