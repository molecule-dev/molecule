import { createProvider, bucketProtectionMeets } from '@molecule/api-uploads-s3'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
const { bucket, keyPrefix, id } = JSON.parse(readFileSync(0, 'utf8'))
const env = process.env
const config = {
  bucket,
  keyPrefix,
  endpoint: env.DEPLOY_TARGET_S3_ENDPOINT,
  region: 'us-east-1',
  forcePathStyle: true,
  credentials: {
    accessKeyId: env.DEPLOY_TARGET_S3_ACCESS_KEY_ID,
    secretAccessKey: env.DEPLOY_TARGET_S3_SECRET_ACCESS_KEY,
  },
}
const store = createProvider(config)
try {
  await store.ping()
  const head = await store.headFile(id)
  const text = (await buffer(await store.getFile(id))).toString()
  const info = { filename: 'hello.txt', encoding: '7bit', mimeType: 'text/plain' }
  const file = store.upload('photo', Readable.from([Buffer.from('hello')]), info, (e) => {
    throw e
  })
  await file.uploadPromise
  const { checkedAt, ...protection } = await store.describeBucketProtection()
  const cases = [
    protection,
    { versioning: 'Enabled', objectLock: { enabled: true } },
    { versioning: 'Enabled', objectLock: { enabled: true, mode: 'GOVERNANCE', days: 1 } },
    { versioning: 'Enabled', objectLock: { enabled: true, mode: 'COMPLIANCE', years: 1 } },
  ].map((p) => [p, bucketProtectionMeets(p, { mode: 'COMPLIANCE', minDays: 30 })])
  const errors = []
  for (const objectLock of [
    { mode: 'bad', retainDays: 1 },
    { mode: 'GOVERNANCE', retainDays: 0 },
    { mode: 'COMPLIANCE', retainDays: 1 },
  ]) {
    try {
      createProvider({ ...config, objectLock, checksumAlgorithm: 'none' })
    } catch (e) {
      errors.push(e.message)
    }
  }
  console.log(
    JSON.stringify({ text, head, info, id: file.id, size: file.size, protection, cases, errors }),
  )
} finally {
  await store.close()
}
