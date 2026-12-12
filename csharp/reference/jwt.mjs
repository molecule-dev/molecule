import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
// Short-lived test material from the local xUnit caller. No ambient signing credentials.
const { key, items } = JSON.parse(readFileSync(0, 'utf8'))
process.env.JWT_PRIVATE_KEY = key
delete process.env.JWT_PUBLIC_KEY
delete process.env.JWT_EXPIRES_TIME
delete process.env.JWT_ALGORITHM
const jwt = await import('@molecule/api-jwt')
const { provider } = await import('@molecule/api-jwt-jsonwebtoken')
jwt.setProvider(provider)
assert.equal(jwt.JWT_ALGORITHM, 'RS256')
assert.equal(jwt.JWT_EXPIRES_TIME, 604800)
const results = []
for (const { algorithm, token, claims } of items) {
  const verified = jwt.verify(token, { algorithms: [algorithm] })
  assert.equal(verified.exp - verified.iat, 604800)
  for (const [k, v] of Object.entries(claims)) assert.equal(verified[k], v)
  const signed = jwt.sign(claims, { algorithm })
  const expired = jwt.sign(claims, { algorithm, expiresIn: -10 })
  const early = jwt.sign(claims, { algorithm, notBefore: 3600 })
  const different = jwt.sign(claims, { algorithm: algorithm === 'RS256' ? 'RS512' : 'RS256' })
  for (const invalid of [expired, early, different])
    assert.throws(() => jwt.verify(invalid, { algorithms: [algorithm] }))
  results.push({ signed, expired, early, different })
}
console.log(JSON.stringify(results))
