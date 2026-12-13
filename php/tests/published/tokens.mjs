import { text as readStdin } from 'node:stream/consumers'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
import { createProvider } from '@molecule/api-jwt-webcrypto'
const { samples, secret, phpWeb, body } = JSON.parse(await readStdin(process.stdin))
process.env.JWT_PRIVATE_KEY = samples.RS256.privateKey
process.env.JWT_PUBLIC_KEY = samples.RS256.publicKey
process.env.JWT_ALGORITHM = 'RS256'
process.env.JWT_EXPIRES_TIME = '604800'
process.env.JWT_REFRESH_TIME = '3600'
const core = await import('@molecule/api-jwt')
core.setProvider(provider)
const web = createProvider({ secret, expiresInSeconds: 120 })
const options = {
  audience: ['client', 'mobile'],
  issuer: 'fixture',
  subject: 'user',
  expiresIn: '2h',
  notBefore: -1,
  keyid: 'test',
  jwtid: 'id-1',
}
const signatures = {}
for (const [algorithm, { privateKey, publicKey, token }] of Object.entries(samples)) {
  const signed = provider.sign(body, { algorithm, ...options }, privateKey)
  const expected = provider.verify(
    token,
    {
      algorithms: [algorithm],
      issuer: ['fixture'],
      audience: 'client',
      subject: 'user',
      complete: true,
    },
    publicKey,
  )
  signatures[algorithm] = { signed, expected, decoded: provider.decode(signed, { complete: true }) }
}
const failure = async (fn) => {
  try {
    await fn()
  } catch (e) {
    return e.message
  }
  throw new Error('Failure expected')
}
const invalid = []
for (const opts of [{ algorithm: 'none' }, { algorithm: 'HS256', header: { alg: 'RS256' } }]) {
  invalid.push(await failure(() => provider.sign(body, opts, secret)))
}
const hs = samples.HS256.token
const rejected = [
  { algorithms: [] },
  { algorithms: ['none'] },
  { issuer: [''] },
  { audience: '' },
  { subject: '' },
  { clockTolerance: -1 },
  { maxAge: 0 },
  { audience: 'other' },
  { issuer: 'other' },
  { subject: 'other' },
  { algorithms: ['RS256'] },
]
for (const opts of rejected) invalid.push(await failure(() => provider.verify(hs, opts, secret)))
const webErrors = [
  await failure(() => createProvider({ secret: 'bad' })),
  await failure(() => createProvider({ secret, expiresInSeconds: 0 })),
]
const coreToken = core.sign(body)
console.log(
  JSON.stringify({
    options,
    signatures,
    invalid,
    rejected,
    webErrors,
    webToken: await web.signAsync(body),
    webClaims: await web.verifyAsync(phpWeb),
    coreToken,
    corePayload: core.verify(coreToken),
    defaults: [core.JWT_ALGORITHM, core.JWT_EXPIRES_TIME, core.JWT_REFRESH_TIME],
  }),
)
