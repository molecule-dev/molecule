import { readFileSync } from 'node:fs'
import { createProvider } from '@molecule/api-jwt-webcrypto'
import { createHmac } from 'node:crypto'
const { secret, token, payload } = JSON.parse(readFileSync(0, 'utf8'))
const p = createProvider({ secret, expiresInSeconds: 120 })
const verified = await p.verifyAsync(token)
const signed = await p.signAsync(payload)
const cases = []
const encode = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
for (const typ of ['JWT', 'jwt', 'application/jwt', 'other', null]) {
  for (const change of [
    {},
    { exp: 1 },
    { exp: null },
    { exp: undefined },
    { iat: undefined },
    { iat: '1' },
    { nbf: verified.exp + 1 },
    { nbf: 1 },
  ]) {
    const data = encode({ alg: 'HS256', typ }) + '.' + encode({ ...verified, ...change })
    const encoded = data + '.' + createHmac('sha256', secret).update(data).digest('base64url')
    let valid = false
    try {
      await p.verifyAsync(encoded)
      valid = true
    } catch {}
    cases.push({ encoded, valid, decoded: p.decode(encoded) })
  }
}
const errors = []
for (const config of [
  { secret: 'short' },
  { secret, expiresInSeconds: 0 },
  { secret, expiresInSeconds: -1 },
]) {
  try {
    createProvider(config)
  } catch (e) {
    errors.push(e.message)
  }
}
console.log(JSON.stringify({ verified, signed, decoded: p.decode(signed), cases, errors }))
