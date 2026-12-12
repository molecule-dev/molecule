const { privateKey, publicKey, token } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
const curve = { name: 'ECDSA', namedCurve: 'P-521' }
const algorithm = { name: 'ECDSA', hash: 'SHA-512' }
const pemBytes = (pem) => Buffer.from(pem.replace(/-----[^-]+-----|\s/g, ''), 'base64')
const verifier = await crypto.subtle.importKey('spki', pemBytes(publicKey), curve, false, [
  'verify',
])
const signer = await crypto.subtle.importKey('pkcs8', pemBytes(privateKey), curve, false, ['sign'])
const [header, payload, signature] = token.split('.')
const input = Buffer.from(`${header}.${payload}`)
const valid = await crypto.subtle.verify(
  algorithm,
  verifier,
  Buffer.from(signature, 'base64url'),
  input,
)
const original = JSON.parse(Buffer.from(payload, 'base64url'))
const external = `${header}.${Buffer.from(JSON.stringify({ ...original, fromWebCrypto: true })).toString('base64url')}`
const signed = await crypto.subtle.sign(algorithm, signer, Buffer.from(external))
process.stdout.write(
  JSON.stringify({
    valid,
    signatureLength: signed.byteLength,
    token: `${external}.${Buffer.from(signed).toString('base64url')}`,
  }),
)
