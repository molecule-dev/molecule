import { generateKeyPairSync } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { provider } from '@molecule/api-jwt-jsonwebtoken'
const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
const { secret, rows } = input
const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
const out = { rows: [] }
const err = (f) => {
  try {
    f()
  } catch (e) {
    return e.message
  }
  throw Error('expected rejection')
}
for (const { algorithm, token, publicKey, options } of rows) {
  const h = algorithm.startsWith('HS')
  const pair = algorithm.startsWith('ES')
    ? generateKeyPairSync('ec', {
        namedCurve: { ES256: 'prime256v1', ES384: 'secp384r1', ES512: 'secp521r1' }[algorithm],
      })
    : rsa
  const key = h ? secret : pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
  const verifyOptions = {
    algorithms: [algorithm],
    issuer: ['test', 'other'],
    audience: 'web',
    subject: 'u',
    complete: true,
    maxAge: '1h',
  }
  const verified = provider.verify(token, verifyOptions, publicKey ?? secret)
  out.rows.push({
    algorithm,
    verifyOptions,
    verified,
    token: provider.sign({ data: 7, iat: verified.payload.iat }, options, key),
    publicKey: h ? null : pair.publicKey.export({ type: 'spki', format: 'pem' }),
  })
}
const token = rows.find((x) => x.algorithm === 'HS256').token
out.verify = [
  { algorithms: [] },
  { algorithms: ['none'] },
  { issuer: '' },
  { issuer: [null] },
  { audience: [] },
  { subject: ' ' },
  { clockTolerance: -1 },
  { maxAge: false },
  { issuer: ['x', 'y'] },
  { subject: 'another' },
  { audience: ['wrong', 'other'] },
  { maxAge: 0 },
  { algorithms: ['HS512'] },
].map((opts) => [opts, err(() => provider.verify(token, opts, secret))])
out.sign = [
  { algorithm: 'none' },
  { header: { alg: 'HS512' }, algorithm: 'HS256' },
  { header: JSON.parse('{"__proto__":{}}') },
  { expiresIn: 'bad' },
].map((opts) => [opts, err(() => provider.sign({}, opts, secret))])
out.time = [{ expiresIn: -60 }, { notBefore: 80 }].map((opts) => {
  const t = provider.sign({}, opts, secret)
  const unsafe = { ignoreExpiration: true, ignoreNotBefore: true, clockTimestamp: 1 }
  return [
    t,
    unsafe,
    err(() => provider.verify(t, unsafe, secret)),
    provider.verify(t, { clockTolerance: 120 }, secret),
  ]
})
out.missing = [err(() => provider.sign({})), err(() => provider.verify(token))]
console.log(JSON.stringify(out))
