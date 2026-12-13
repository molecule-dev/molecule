import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
const [kind, store, id] = process.argv.slice(2)
process.env.FILE_UPLOAD_PATH = store
const provider =
  kind === 'filesystem'
    ? (await import('@molecule/api-uploads-filesystem')).provider
    : (await import('@molecule/api-uploads-s3')).createProvider({
        bucket: store,
        keyPrefix: 'assets/',
        region: 'us-east-1',
        forcePathStyle: true,
        endpoint: process.env.DEPLOY_TARGET_S3_ENDPOINT,
        credentials: {
          accessKeyId: process.env.DEPLOY_TARGET_S3_ACCESS_KEY_ID,
          secretAccessKey: process.env.DEPLOY_TARGET_S3_SECRET_ACCESS_KEY,
        },
        checksumAlgorithm: 'none',
      })
await provider.ping()
const payload = Buffer.alloc(5 * 1024 * 1024 + 777, 0xa7)
assert.deepEqual(await buffer(await provider.getFile(id)), payload)
for (const other of ['../file', '.gitignore', id.toUpperCase(), id + '/', 'other/' + id, '']) {
  assert.equal(await provider.getFile(other), null)
  await provider.deleteFile(other)
}
await provider.deleteFile(id)
assert.equal(await provider.getFile(id), null)
let refusal
const info = { filename: 'Résumé.txt', encoding: 'binary', mimeType: 'text/html' }
const failed = provider.upload('asset', Readable.from(payload), info, (e) => {
  refusal = e
})
assert.equal(failed.uploaded, false)
assert.equal(refusal.status, 415)
const result = provider.upload(
  'asset',
  Readable.from(payload),
  { ...info, mimeType: 'text/plain' },
  (e) => {
    throw e
  },
)
await result.uploadPromise
assert.equal(result.uploaded, true)
if (kind === 's3') {
  assert.equal((await provider.headFile(result.id)).bytes, payload.length)
  provider.client.destroy()
}
const { fieldname, filename, encoding, mimetype, size, uploaded } = result
console.log(
  JSON.stringify({
    id: result.id,
    fieldname,
    filename,
    encoding,
    mimetype,
    size,
    uploaded,
    refused: refusal.errorKey,
  }),
)
