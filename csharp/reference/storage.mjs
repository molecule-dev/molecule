import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createProvider } from '@molecule/api-uploads-s3'
const { bucket, key, invalid } = JSON.parse(readFileSync(0, 'utf8'))
assert.match(bucket, /^test[a-f0-9]{32}$/)
const client = createProvider({
  bucket,
  region: 'us-east-1',
  endpoint: process.env.MOLECULE_TEST_MINIO,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MOLECULE_TEST_S3_USER,
    secretAccessKey: process.env.MOLECULE_TEST_S3_PASSWORD,
  },
})
try {
  await client.ping()
  assert.equal(await client.getFile(invalid), null)
  const refusals = []
  for (const mimeType of [
    'TEXT/HTML;charset=utf-8',
    'image/svg+xml',
    'application/xml',
    'text/livescript',
    'application/x-javascript',
  ]) {
    let refusal
    client.upload(
      'file',
      Readable.from([]),
      { filename: 'invalid', encoding: 'binary', mimeType },
      (e) => {
        refusal = e
      },
    )
    assert.equal(refusal?.status, 415)
    refusals.push([mimeType, refusal.status, refusal.errorKey, refusal.message])
  }
  const original = await client.getFile(key)
  assert.ok(original)
  assert.deepEqual([...(await buffer(original))], [0, 13, 10, 255])
  const file = client.upload(
    'file',
    Readable.from([Buffer.from([255, 0, 10, 13])]),
    { filename: 'binary.dat', encoding: 'binary', mimeType: 'application/octet-stream' },
    (e) => {
      throw e
    },
  )
  await file.uploadPromise
  assert.ok(file.uploaded)
  await client.deleteFile(key)
  assert.equal(await client.getFile(key), null)
  console.log(JSON.stringify({ id: file.id, refusals }))
} finally {
  await client.close()
}
