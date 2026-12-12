import { json } from 'node:stream/consumers'
import { strict as assert } from 'node:assert'
import { createProvider } from '@molecule/api-jwt-webcrypto'
const { secret, token, payload } = await json(process.stdin)
const api = createProvider({ secret, expiresInSeconds: 120 })
const decoded = await api.verifyAsync(token)
assert.deepEqual(api.decode(token), decoded)
const { iat, exp, ...claims } = decoded
assert.equal(exp - iat, 120)
assert.deepEqual(claims, payload)
const errors = []
for (const options of [{ secret: 'short' }, { secret, expiresInSeconds: 0 }]) {
  try {
    createProvider(options)
  } catch (e) {
    errors.push(e.message)
  }
}
const signed = await api.signAsync({ ...payload, iat: 0, exp: 1 })
const future = await api.signAsync({ ...payload, nbf: iat + 3600 })
const wrong = await createProvider({ secret: secret + 'x' }).signAsync(payload)
for (const invalid of [future, wrong, signed + '.x', 'bad'])
  await assert.rejects(api.verifyAsync(invalid))
console.log(JSON.stringify({ signed, future, wrong, claims: api.decode(signed), errors }))
