import { readFileSync } from 'node:fs'
import { createProvider } from '@molecule/api-jwt-webcrypto'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
const input = JSON.parse(readFileSync(0, 'utf8'))
process.env.JWT_PRIVATE_KEY = input.rsa
process.env.JWT_PUBLIC_KEY = input.public
process.env.JWT_ALGORITHM = 'RS256'
process.env.JWT_EXPIRES_TIME = '604800'
const api = await import('@molecule/api-jwt')
api.setProvider(provider)
const result = {}
const opts = {
  issuer: 'example',
  subject: 'test',
  audience: ['app', 'server'],
  keyid: 'v1',
  jwtid: 'id',
}
for (const [alg, token] of Object.entries(input.tokens)) {
  const [privateKey, publicKey] = alg.startsWith('HS')
    ? [input.secret, input.secret]
    : alg.startsWith('ES')
      ? [input[alg], input[alg + 'pub']]
      : [input.rsa, input.public]
  const verified = api.verify(
    token,
    { algorithms: [alg], issuer: 'example', audience: 'app', subject: 'test', complete: true },
    publicKey,
  )
  const signed = api.sign(
    { value: 123, ...(alg === 'RS256' ? {} : { iat: input.now }) },
    { ...opts, algorithm: alg },
    privateKey,
  )
  result[alg] = { verified, signed, decoded: api.decode(signed, { complete: true }) }
}
const web = createProvider({ secret: input.secret, expiresInSeconds: 120 })
const signed = await web.signAsync({ name: 'browser' })
result.web = { signed, claims: web.decode(signed), verified: await web.verifyAsync(input.web) }
const errors = []
for (const check of [
  () => createProvider({ secret: 'bad' }),
  () => createProvider({ secret: input.secret, expiresInSeconds: 0 }),
  () => provider.sign({}, { algorithm: 'none' }, input.secret),
  () => provider.sign({}, { algorithm: 'HS256', header: { alg: 'RS256' } }, input.secret),
  ...[
    { algorithms: [] },
    { algorithms: ['none'] },
    { subject: '' },
    { issuer: [] },
    { audience: [''] },
    { clockTolerance: -1 },
  ].map((options) => () => provider.verify(signed, options, input.secret)),
]) {
  try {
    check()
  } catch (e) {
    errors.push(e.message)
  }
}
console.log(JSON.stringify({ ...result, errors }))
