import { text as readStdin } from 'node:stream/consumers'
import { createProvider } from '@molecule/api-jwt-webcrypto'
import { createHmac } from 'node:crypto'

const { secret, token, payload } = JSON.parse(await readStdin(process.stdin))
const p = createProvider({ secret, expiresInSeconds: 120 })
const verified = await p.verifyAsync(token)
const signed = await p.signAsync(payload)

// Default lifetime = 604800s (7 days)
const defaultProvider = createProvider({ secret })
const defaultSigned = await defaultProvider.signAsync({ sub: 'default-ttl' })
const defaultDecoded = defaultProvider.decode(defaultSigned)

// Multi-byte UTF-8 32-byte boundary (16 x 'é' = 32 bytes ok; 15 x 'é' + 'a' = 31 bytes throws)
const multibyte32 = 'é'.repeat(16)
const multibyte31 = 'é'.repeat(15) + 'a'
const mbProvider = createProvider({ secret: multibyte32 })
const mbSigned = await mbProvider.signAsync({ ok: true })
const mbVerified = await mbProvider.verifyAsync(mbSigned)
let mb31Error = null
try {
  createProvider({ secret: multibyte31 })
} catch (e) {
  mb31Error = e.message
}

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

// Additional header/algorithm/crit rejections
const rejectedTokens = []
for (const [hdr, algHash] of [
  [{ alg: 'none', typ: 'JWT' }, null],
  [{ alg: 'HS384', typ: 'JWT' }, 'sha384'],
  [{ alg: 'HS512', typ: 'JWT' }, 'sha512'],
  [{ alg: 'HS256', typ: 'JWT', crit: ['exp'] }, 'sha256'],
]) {
  const data = encode(hdr) + '.' + encode(verified)
  const sig = algHash ? createHmac(algHash, secret).update(data).digest('base64url') : ''
  const tok = data + '.' + sig
  let valid = false
  try {
    await p.verifyAsync(tok)
    valid = true
  } catch {}
  rejectedTokens.push({ encoded: tok, valid })
}

// Non-object payload decode must return null
const nonObjectDecodes = ['"hello"', '123', '[1,2]', 'true', 'null'].map((raw) => {
  const tok =
    encode({ alg: 'HS256', typ: 'JWT' }) + '.' + Buffer.from(raw).toString('base64url') + '.sig'
  return { encoded: tok, decoded: p.decode(tok) }
})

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

console.log(
  JSON.stringify({
    verified,
    signed,
    decoded: p.decode(signed),
    defaultDelta: defaultDecoded.exp - defaultDecoded.iat,
    mbVerifiedOk: mbVerified.ok === true,
    mb31Error,
    cases,
    rejectedTokens,
    nonObjectDecodes,
    errors,
  }),
)
