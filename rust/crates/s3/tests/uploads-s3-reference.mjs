import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const { createProvider } = await import(pathToFileURL(process.argv[2]))
const { bucket, prefix, saved, invalid, absent } = JSON.parse(await text(process.stdin))
const config = {
  bucket,
  endpoint: process.env.MOLECULE_TEST_MINIO_URL,
  forcePathStyle: true,
  credentials: {
    accessKeyId: process.env.MOLECULE_TEST_MINIO_ACCESS_KEY,
    secretAccessKey: process.env.MOLECULE_TEST_MINIO_SECRET_KEY,
  },
  keyPrefix: prefix,
}
const store = createProvider(config)
assert.equal(await text(await store.getFile(saved)), 'rust-native-upload')
const { bytes, etag, lastModified } = await store.headFile(saved)
assert.equal(await store.headFile(absent), null)
assert.equal(await store.getFile(absent), null)
assert.equal(await store.headFile(invalid), null)
assert.equal(await store.getFile(invalid), null)
await store.deleteFile(invalid)

const missing = createProvider({ ...config, bucket: `${bucket}-absent` })
await assert.rejects(missing.headFile(saved), { name: 'NoSuchBucket' })
await assert.rejects(missing.getFile(saved), { name: 'NoSuchBucket' })

const uploaded = store.upload(
  'file',
  Readable.from([Buffer.from('rust-published-upload')]),
  { filename: 'rust-fixture.txt', encoding: 'binary', mimeType: 'text/plain' },
  (error) => {
    throw error
  },
)
await uploaded.uploadPromise
assert.ok(uploaded.uploaded)
assert.ok(uploaded.id.startsWith(prefix))
assert.equal(uploaded.size, Buffer.byteLength('rust-published-upload'))
await store.deleteFile(saved)
process.stdout.write(
  JSON.stringify({ bytes, etag, lastModified, id: uploaded.id, location: uploaded.location }),
)
