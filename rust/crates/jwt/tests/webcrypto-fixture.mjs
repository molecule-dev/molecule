const { secret, token } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
const key = await crypto.subtle.importKey(
  'raw',
  new TextEncoder().encode(secret),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign', 'verify'],
)
const [header, payload, signature] = token.split('.')
const input = new TextEncoder().encode(`${header}.${payload}`)
const valid = await crypto.subtle.verify('HMAC', key, Buffer.from(signature, 'base64url'), input)
const original = JSON.parse(Buffer.from(payload, 'base64url'))
const added = Buffer.from(JSON.stringify({ ...original, fromWebCrypto: true })).toString(
  'base64url',
)
const external = `${header}.${added}`
const signed = Buffer.from(
  await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(external)),
)
process.stdout.write(
  JSON.stringify({
    valid,
    header: JSON.parse(Buffer.from(header, 'base64url')),
    token: `${external}.${signed.toString('base64url')}`,
  }),
)
