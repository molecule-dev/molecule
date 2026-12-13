import { generateKeyPairSync, sign } from 'node:crypto'
import * as apple from '@molecule/api-oauth-apple'
import * as http from '@molecule/api-http'
import * as bond from '@molecule/api-bond'
import { strict as assert } from 'node:assert'
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const jwk = {
  ...rsa.publicKey.export({ format: 'jwk' }),
  kid: 'published',
  use: 'sig',
  alg: 'RS256',
}
const now = 1800000000
Date.now = () => now * 1000
Object.assign(process.env, {
  OAUTH_APPLE_CLIENT_ID: 'test-client',
  OAUTH_APPLE_TEAM_ID: 'team',
  OAUTH_APPLE_KEY_ID: 'fixture',
  OAUTH_APPLE_PRIVATE_KEY: ec.privateKey.export({ type: 'pkcs8', format: 'pem' }),
})
const base = {
  iss: 'https://appleid.apple.com',
  aud: 'test-client',
  exp: now + 3600,
  iat: now,
  sub: 'unique',
  email: 'alice@example.invalid',
  email_verified: 'true',
}
const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
function mint(changes, header = {}) {
  const data =
    part({ typ: 'JWT', kid: 'published', alg: 'RS256', ...header }) +
    '.' +
    part({ ...base, ...changes })
  return data + '.' + sign('sha256', Buffer.from(data), rsa.privateKey).toString('base64url')
}
const token = mint({})
let client
http.setClient({
  async get(url) {
    assert.equal(url, apple.APPLE_JWKS_URL)
    return { data: { keys: [jwk] } }
  },
  async post(url, body) {
    assert.equal(url, apple.APPLE_TOKEN_URL)
    const input = new URLSearchParams(body)
    client = input
      .get('client_secret')
      .split('.')
      .slice(0, 2)
      .map((p) => JSON.parse(Buffer.from(p, 'base64url')))
    return { data: { access_token: 'ephemeral', refresh_token: 'discard', id_token: token } }
  },
})
const profile = await apple.verify('code', undefined, 'https://demo.test')
const rows = []
for (const value of [
  token,
  mint({ aud: ['test-client', 'other'] }),
  mint({ sub: ' ' }),
  mint({ iss: 'invalid' }),
  mint({ aud: 'bad' }),
  mint({ exp: now }),
  mint({ iat: undefined }),
  mint({ exp: undefined }),
  mint({ nbf: now + 10 }),
  mint({}, { alg: 'RS512' }),
  mint({}, { kid: 'other' }),
  token.slice(0, -12) + 'changed',
  'broken',
]) {
  let claims = null
  try {
    claims = await apple.verifyIdToken(value)
  } catch (e) {
    assert.ok(e instanceof Error)
  }
  rows.push({ value, claims })
}
console.log(JSON.stringify({ profile, jwk, client, rows }))
