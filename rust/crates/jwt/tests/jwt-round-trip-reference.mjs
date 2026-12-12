import { pathToFileURL } from 'node:url'

const { module, algorithm, privateKey, publicKey, rustToken } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
const { provider } = await import(pathToFileURL(module).href)
const rustClaims = provider.verify(
  rustToken,
  {
    algorithms: [algorithm],
    audience: 'rust-editor',
    issuer: 'rust-fixture',
    subject: 'rust-user',
    maxAge: 120,
    clockTolerance: 2,
  },
  publicKey,
)
const { header: rustHeader } = provider.decode(rustToken, { complete: true })
const nodeToken = provider.sign(
  { profile: { enabled: true, groups: ['rust-team'] } },
  {
    algorithm,
    audience: ['rust-reader', 'rust-editor'],
    issuer: 'rust-fixture',
    subject: 'rust-user',
    jwtid: 'rust-round-trip',
    keyid: 'rust-ephemeral',
    header: { alg: algorithm, typ: 'rust-session+jwt' },
    expiresIn: 120,
    notBefore: 0,
  },
  privateKey,
)
process.stdout.write(JSON.stringify({ rustClaims, rustHeader, nodeToken }))
