import { generateKeyPairSync, sign } from 'node:crypto'
import { setClient } from '@molecule/api-http'
import {
  createMicrosoftProvider,
  getAuthorizeUrl,
  verify,
  allowedIssuers,
} from '@molecule/api-oauth-microsoft'
const config = { CLIENT_ID: 'fixture', CLIENT_SECRET: 'test only', TENANT_ID: 'common' }
for (const [key, value] of Object.entries(config)) process.env['OAUTH_MICROSOFT_' + key] = value
const profile = {
  id: 'user',
  mail: null,
  userPrincipalName: 'a@example.test',
  givenName: 'A',
  surname: 'Sample',
}
const refreshed = {
  access_token: 'refreshed',
  refresh_token: 'new',
  expires_in: 3600,
  scope: 'profile',
}
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const issuer = 'https://login.microsoftonline.com/{tenantid}/v2.0'
const keys = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'fixture', issuer }] }
const requests = []
const replies = [
  [200, { access_token: 'fixture' }],
  [200, profile],
  [400, { error: 'invalid_grant' }],
  [200, refreshed],
  [200, keys],
  [200, keys],
]
async function request(url, body, options) {
  const [status, data] = replies[requests.length]
  requests.push({
    url,
    body,
    bearer: options.headers.authorization ?? '',
    redirect: options.redirect,
    timeout: options.timeout,
  })
  if (status !== 200) throw Object.assign(new Error('test'), { response: { status, data } })
  return { status, data }
}
setClient({ get: (url, opts) => request(url, '', opts), post: request })
const options = {
  state: 'abc 012',
  redirectUri: 'https://app.example.test/login',
  codeChallenge: 'fixture-challenge',
}
const url = getAuthorizeUrl(options)
const results = [
  await verify('code', 'pkce', options.redirectUri),
  await verify('rejected', 'pkce', options.redirectUri),
]
const provider = createMicrosoftProvider()
const refresh = await provider.refreshAccessToken('refresh')
const tid = '01234567-1234-1234-1234-123456789abc'
const now = Math.floor(Date.now() / 1000)
const claims = {
  sub: '123',
  tid,
  iss: issuer.replace('{tenantid}', tid),
  iat: now - 60,
  exp: now + 3600,
  aud: 'fixture',
  name: 'test',
  email: 'x@example.test',
}
const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url')
const tokens = []
for (const patch of [
  {},
  { exp: now - 10 },
  { nbf: now + 3600 },
  { aud: 'other' },
  { tid: 'other' },
  { iss: 'https://invalid.test/' },
  { sub: ' ' },
  { iat: null },
  { kid: 'missing' },
  { kid: 'another' },
  { corrupt: true },
]) {
  const input =
    encode({ alg: 'RS256', kid: patch.kid ?? 'fixture' }) + '.' + encode({ ...claims, ...patch })
  const token =
    input +
    '.' +
    sign('RSA-SHA256', Buffer.from(input + (patch.corrupt ? '!' : '')), privateKey).toString(
      'base64url',
    )
  try {
    tokens.push({ token, result: await provider.verifyIdToken(token) })
  } catch (e) {
    tokens.push({ token, error: e.message })
  }
}
const issuers = ['common', 'organizations', 'consumers', tid].flatMap((authority) =>
  [tid, '9188040d-6c67-4c5b-b112-36a304b66dad', 'invalid'].map((id) => [
    authority,
    id,
    allowedIssuers(authority, id),
  ]),
)
console.log(
  JSON.stringify({ config, options, url, results, replies, refresh, tokens, issuers, requests }),
)
