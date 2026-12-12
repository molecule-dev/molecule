import { readFileSync, writeFileSync } from 'node:fs'
import { createHash, X509Certificate } from 'node:crypto'
const input = readFileSync(
  new URL('../../packages/api/bonds/payments/apple/src/appleRootCertificate.ts', import.meta.url),
  'utf8',
)
const base64 = input
  .split('APPLE_ROOT_CA_G3_BASE64 =')[1]
  .split('/**')[0]
  .match(/'[^']+'/g)
  .map((s) => s.slice(1, -1))
  .join('')
const cert = new X509Certificate(Buffer.from(base64, 'base64'))
if (
  createHash('sha256').update(cert.raw).digest('hex') !==
  '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179'
)
  throw new Error('Review Apple Root CA G3 certificate rotation before updating the trust anchor')
const file = new URL('../core/src/main/resources/dev/molecule/apple-root-g3.pem', import.meta.url)
if (process.argv.includes('--check')) {
  if (readFileSync(file, 'utf8') !== cert.toString()) throw new Error('Run sync-apple-root.mjs')
} else writeFileSync(file, cert.toString())
