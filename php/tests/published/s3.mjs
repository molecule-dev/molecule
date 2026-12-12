import { Readable } from 'node:stream'
import { createProvider, bucketProtectionMeets } from '@molecule/api-uploads-s3'
const bucket = process.argv[2]
const config = {
  bucket,
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:9000',
  forcePathStyle: true,
  keyPrefix: 'fixture/',
  credentials: {
    accessKeyId: process.env.DEPLOY_TARGET_S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.DEPLOY_TARGET_S3_SECRET_ACCESS_KEY,
  },
}
const provider = createProvider(config)
const checks = []
for (const objectLock of [
  { mode: 'bad', retainDays: 1 },
  { mode: 'COMPLIANCE', retainDays: 0 },
  { mode: 'GOVERNANCE', retainDays: 1 },
]) {
  try {
    createProvider({ ...config, objectLock, checksumAlgorithm: 'none' })
    throw new Error('expected validation error')
  } catch (e) {
    checks.push(e.message)
  }
}
const protection = await provider.describeBucketProtection()
delete protection.checkedAt
const want = { mode: 'COMPLIANCE', minDays: 365 }
const policies = [
  protection,
  { versioning: 'Enabled', objectLock: { enabled: true, mode: 'GOVERNANCE', days: 7 } },
  { versioning: 'Enabled', objectLock: { enabled: true, mode: 'COMPLIANCE', years: 1 } },
  { versioning: 'Suspended', objectLock: { enabled: true } },
]
const decisions = policies.map((p) => bucketProtectionMeets(p, want))
const info = { mimeType: 'application/octet-stream', filename: 'asset.bin', encoding: 'binary' }
await provider.ping()
const file = provider.upload('asset', Readable.from([Buffer.from('data\0bytes')]), info, () => {})
try {
  await file.uploadPromise
  const { size, filename, mimetype, fieldname, encoding, uploaded } = file
  const head = await provider.headFile(file.id)
  const chunks = []
  for await (const chunk of await provider.getFile(file.id)) chunks.push(chunk)
  await provider.deleteFile(file.id)
  const after = [await provider.getFile(file.id), await provider.headFile(file.id)]
  console.log(
    JSON.stringify({
      policies,
      want,
      decisions,
      checks,
      protection,
      info,
      metadata: { size, filename, mimetype, fieldname, encoding, uploaded },
      bytes: head.bytes,
      etag: head.etag,
      body: Buffer.concat(chunks).toString(),
      after,
    }),
  )
} finally {
  await provider.deleteFile(file.id)
  await provider.close()
}
