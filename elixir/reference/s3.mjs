import { Readable } from 'node:stream'
import { createProvider, bucketProtectionMeets } from '@molecule/api-uploads-s3'
const [bucket, id] = process.argv.slice(2)
const provider = createProvider({
  bucket,
  region: 'us-east-1',
  endpoint: 'http://127.0.0.1:9010',
  forcePathStyle: true,
  keyPrefix: 'docs/',
  credentials: { accessKeyId: 'localtest', secretAccessKey: 'localtest' },
})
try {
  await provider.ping()
  const head = await provider.headFile(id)
  const data = await (await provider.getFile(id)).transformToByteArray()
  const protection = await provider.describeBucketProtection()
  const want = { mode: 'COMPLIANCE', minDays: 730 }
  const rows = [
    protection,
    ...['Enabled', 'Suspended', 'off'].flatMap((versioning) =>
      [
        { enabled: true },
        { enabled: true, mode: 'GOVERNANCE', days: 60 },
        { enabled: true, mode: 'COMPLIANCE', years: 2 },
      ].map((objectLock) => ({ versioning, objectLock })),
    ),
  ].map((p) => [p, bucketProtectionMeets(p, want)])
  const file = provider.upload(
    'item',
    Readable.from([Buffer.from(data)]),
    { filename: 'data.bin', encoding: '7bit', mimeType: 'application/octet-stream' },
    (e) => {
      throw e
    },
  )
  await file.uploadPromise
  await provider.deleteFile(id)
  console.log(
    JSON.stringify({
      head,
      bytes: Buffer.from(data).toString('hex'),
      rows,
      id: file.id,
      other: await provider.headFile(file.id),
      deleted: await provider.headFile(id),
    }),
  )
} finally {
  await provider.close()
}
