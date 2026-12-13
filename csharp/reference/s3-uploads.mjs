import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import {
  setProvider as setAnalytics,
  resetBondFailureThrottleForTests,
} from '@molecule/api-analytics'
import { createProvider, configFromEnv, bucketProtectionMeets } from '@molecule/api-uploads-s3'

const input = JSON.parse(readFileSync(0, 'utf8'))

const out = {}

// 1. Validation of createProvider config (objectLock / checksumAlgorithm)
out.configErrors = []
for (const cfg of [
  { bucket: 'b', objectLock: { mode: 'BAD', retainDays: 7 } },
  { bucket: 'b', objectLock: { mode: 'GOVERNANCE', retainDays: 0 } },
  { bucket: 'b', objectLock: { mode: 'COMPLIANCE', retainDays: -5 } },
  { bucket: 'b', objectLock: { mode: 'COMPLIANCE', retainDays: 7 }, checksumAlgorithm: 'none' },
]) {
  try {
    createProvider(cfg)
    assert.fail('expected invalid S3UploadsConfig to throw')
  } catch (e) {
    out.configErrors.push(e.message)
  }
}

// 2. Missing bucket error message for explicit createProvider
{
  const emptyBucket = createProvider({ bucket: '' })
  let errMsg = null
  emptyBucket.upload(
    'file',
    Readable.from([Buffer.from('x')]),
    { filename: 'a.txt', encoding: 'binary', mimeType: 'text/plain' },
    (e) => {
      errMsg = e.message
    },
  )
  out.missingBucketMessage = errMsg
  await emptyBucket.close()
}

// 3. configFromEnv snapshot
{
  const saved = { ...process.env }
  try {
    delete process.env.AWS_S3_BUCKET
    process.env.BUCKET_NAME = 'tigris-bucket'
    delete process.env.AWS_S3_ENDPOINT
    process.env.AWS_ENDPOINT_URL_S3 = 'http://minio.local:9000'
    delete process.env.AWS_S3_REGION
    process.env.AWS_REGION = 'eu-west-1'
    process.env.AWS_S3_FORCE_PATH_STYLE = 'true'
    process.env.AWS_S3_CONNECTION_TIMEOUT_MS = '2500'
    process.env.AWS_S3_SOCKET_TIMEOUT_MS = '12000'
    out.envConfig = configFromEnv()
  } finally {
    for (const k of [
      'AWS_S3_BUCKET',
      'BUCKET_NAME',
      'AWS_S3_ENDPOINT',
      'AWS_ENDPOINT_URL_S3',
      'AWS_S3_REGION',
      'AWS_REGION',
      'AWS_S3_FORCE_PATH_STYLE',
      'AWS_S3_CONNECTION_TIMEOUT_MS',
      'AWS_S3_SOCKET_TIMEOUT_MS',
    ]) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

// 4. bucketProtectionMeets cases
const protectionCases = [
  [
    { versioning: 'off', objectLock: { enabled: false }, checkedAt: '2026-01-01T00:00:00.000Z' },
    { mode: 'GOVERNANCE', minDays: 30 },
  ],
  [
    {
      versioning: 'Suspended',
      objectLock: { enabled: true },
      checkedAt: '2026-01-01T00:00:00.000Z',
    },
    { mode: 'COMPLIANCE', minDays: 30 },
  ],
  [
    {
      versioning: 'Enabled',
      objectLock: { enabled: true, mode: 'GOVERNANCE', days: 10 },
      checkedAt: '2026-01-01T00:00:00.000Z',
    },
    { mode: 'COMPLIANCE', minDays: 30 },
  ],
  [
    {
      versioning: 'Enabled',
      objectLock: { enabled: true, mode: 'COMPLIANCE', years: 1 },
      checkedAt: '2026-01-01T00:00:00.000Z',
    },
    { mode: 'GOVERNANCE', minDays: 365 },
  ],
]
out.protectionChecks = protectionCases.map(([p, want]) => ({
  protection: p,
  want,
  result: bucketProtectionMeets(p, want),
}))

if (input.mode === 'contract') {
  console.log(JSON.stringify(out))
  process.exit(0)
}

// Live MinIO comparison
const { bucket, missingBucket, prefix = 'uploads/' } = input
assert.match(bucket, /^test[a-f0-9]{32}$/)

const bondFailures = []
setAnalytics({
  identify: async () => {},
  track: async (event) => {
    if (event.name === 'bond.failure') {
      bondFailures.push(`${event.properties?.bond}:${event.properties?.operation}`)
    }
  },
  page: async () => {},
})
resetBondFailureThrottleForTests()

const baseCfg = {
  region: 'us-east-1',
  endpoint: process.env.MOLECULE_TEST_MINIO,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MOLECULE_TEST_S3_USER,
    secretAccessKey: process.env.MOLECULE_TEST_S3_PASSWORD,
  },
}

const client = createProvider({ ...baseCfg, bucket, keyPrefix: prefix })
const missing = createProvider({ ...baseCfg, bucket: missingBucket })

try {
  await client.ping()

  // Invalid IDs return null / no-op without hitting S3
  const invalidIds = [
    '',
    'not-a-uuid',
    '../escape',
    '00000000-0000-4000-8000-000000000000', // missing prefix
    prefix + '00000000-0000-1000-8000-000000000000', // not v4
    prefix + '00000000-0000-4000-8000-000000000000'.toUpperCase(),
  ]
  out.invalidIds = []
  for (const id of invalidIds) {
    const got = await client.getFile(id)
    const head = await client.headFile(id)
    await client.deleteFile(id)
    out.invalidIds.push({ id, got, head })
  }

  // Missing valid v4 ID returns null for getFile and headFile (no bond failure)
  const absentId = prefix + '11111111-2222-4333-8444-555555555555'
  out.absentGet = await client.getFile(absentId)
  out.absentHead = await client.headFile(absentId)

  // Small binary upload + head + get + delete
  const smallBytes = Buffer.from([0, 1, 2, 127, 128, 254, 255])
  const smallFile = client.upload(
    'file',
    Readable.from([smallBytes]),
    { filename: 'small.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
    (e) => {
      throw e
    },
  )
  await smallFile.uploadPromise
  assert.ok(smallFile.id.startsWith(prefix))
  const smallHead = await client.headFile(smallFile.id)
  const smallRead = await buffer(await client.getFile(smallFile.id))
  out.small = {
    bytes: smallHead.bytes,
    hasEtag: Boolean(smallHead.etag),
    hasLastModified: smallHead.lastModified instanceof Date,
    matches: smallRead.equals(smallBytes),
  }
  await client.deleteFile(smallFile.id)
  out.afterDeleteHead = await client.headFile(smallFile.id)

  // Multipart upload (> 5 MiB)
  const largeSize = 5 * 1024 * 1024 + 12345
  const largeBuf = Buffer.alloc(largeSize)
  for (let i = 0; i < largeSize; i += 4096) largeBuf[i] = (i / 4096) & 0xff
  const largeFile = client.upload(
    'archive',
    Readable.from([largeBuf.subarray(0, 3 * 1024 * 1024), largeBuf.subarray(3 * 1024 * 1024)]),
    { filename: 'large.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
    (e) => {
      throw e
    },
  )
  await largeFile.uploadPromise
  const largeHead = await client.headFile(largeFile.id)
  const largeRead = await buffer(await client.getFile(largeFile.id))
  out.large = {
    bytes: largeHead.bytes,
    matches: largeRead.equals(largeBuf),
  }
  await client.deleteFile(largeFile.id)

  // Bucket protection on plain MinIO bucket
  const protection = await client.describeBucketProtection()
  out.protection = {
    versioning: protection.versioning,
    objectLock: protection.objectLock,
  }

  // Abort upload rejects with UploadAbortedError and does not invoke onError
  let abortOnError = false
  const stalled = new Readable({ read() {} })
  stalled.push(Buffer.from('aborted-chunk'))
  const abortedFile = client.upload(
    'file',
    stalled,
    { filename: 'abort.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
    () => {
      abortOnError = true
    },
  )
  const abortedPromise = abortedFile.uploadPromise
  await client.abortUpload(abortedFile)
  try {
    await abortedPromise
    assert.fail('expected abortUpload to reject uploadPromise')
  } catch (e) {
    out.abort = {
      name: e.name,
      message: e.message,
      onErrorCalled: abortOnError,
      headAfter: await client.headFile(abortedFile.id),
    }
  }

  // Missing bucket errors + bond failure telemetry
  const validId = '11111111-2222-4333-8444-555555555555'
  try {
    await missing.headFile(validId)
    assert.fail('expected missing bucket headFile to throw')
  } catch (e) {
    out.missingBucketHeadError = e.message
  }
  try {
    await missing.getFile(validId)
    assert.fail('expected missing bucket getFile to throw')
  } catch {
    out.missingBucketGetThrew = true
  }
  try {
    const f = missing.upload(
      'file',
      Readable.from([Buffer.from('x')]),
      { filename: 'a.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
      () => {},
    )
    await f.uploadPromise
    assert.fail('expected missing bucket upload to throw')
  } catch {
    out.missingBucketUploadThrew = true
  }

  out.telemetry = [...new Set(bondFailures)].sort()
  console.log(JSON.stringify(out))
} finally {
  await client.close()
  await missing.close()
}
