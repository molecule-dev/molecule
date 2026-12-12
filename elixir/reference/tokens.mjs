import { generateKeyPairSync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createProvider } from '@molecule/api-jwt-webcrypto'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})
process.env.JWT_PUBLIC_KEY = publicKey
process.env.JWT_PRIVATE_KEY = privateKey
process.env.JWT_ALGORITHM = 'RS256'
const api = await import('@molecule/api-jwt')
api.setProvider(provider)
const verified = api.verify(input.rsa, { algorithms: ['RS256'] }, input.public)
const claims = { id: 'device', deviceId: 'device', userId: 'user' }
const rsa = api.sign(claims, { algorithm: 'RS256', expiresIn: 120 }, privateKey)
const web = createProvider({ secret: input.secret, expiresInSeconds: 120 })
const signed = await web.signAsync(claims)
const hmac = await web.verifyAsync(input.hmac)
const conventional = provider.verify(input.hmac, { algorithms: ['HS256'] }, input.secret)
const failures = []
for (const opts of [
  { secret: 'short' },
  ...[-1, 0, 1.2].map((expiresInSeconds) => ({ secret: input.secret, expiresInSeconds })),
]) {
  try {
    createProvider(opts)
  } catch (e) {
    failures.push(e.message)
  }
}
const expired = provider.sign(claims, { algorithm: 'HS256', expiresIn: -1 }, input.secret)
const future = provider.sign(
  claims,
  { algorithm: 'HS256', expiresIn: 300, notBefore: 120 },
  input.secret,
)
const wrongType = provider.sign(
  claims,
  { algorithm: 'HS256', expiresIn: 120, header: { typ: 'not-a-session' } },
  input.secret,
)
const rejected = []
for (const token of [expired, future, wrongType, rsa, 'invalid']) {
  try {
    await web.verifyAsync(token)
    rejected.push(false)
  } catch {
    rejected.push(true)
  }
}
console.log(
  JSON.stringify({
    verified,
    publicKey,
    rsa,
    claims,
    signed,
    hmac,
    conventional,
    failures,
    expired,
    future,
    wrongType,
    rejected,
    decoded: web.decode(signed),
    invalid: web.decode('invalid'),
  }),
)
