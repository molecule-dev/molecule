import assert from 'node:assert/strict'
import { Console } from 'node:console'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

globalThis.console = new Console(process.stderr)

const [modules, nativeId] = process.argv.slice(2)
const load = (name) => import(pathToFileURL(join(modules, '@molecule', name, 'dist/index.js')))
const [{ createProvider }, { createProvider: createAes }, { provider: inner }] = await Promise.all([
  load('api-uploads-encrypted'),
  load('api-encryption-aes'),
  load('api-uploads-filesystem'),
])
const encrypted = createProvider({
  inner,
  encryption: createAes({ key: process.env.ENCRYPTION_KEY }),
  chunkBytes: 4096,
})

assert.equal(encrypted.parseId(nativeId).context, 'rust-upload')
await assert.rejects(encrypted.getFile(nativeId, { expectContext: 'rust-other-context' }), {
  name: 'EncryptionContextMismatchError',
})
const read = await encrypted.getFile(nativeId, { expectContext: 'rust-upload' })
assert.deepEqual(await buffer(read), Buffer.from('rust-native-stream-💡'.repeat(750)))
await encrypted.deleteFile(nativeId)
assert.equal(await encrypted.getFile(nativeId), null)

const info = { filename: 'rust-published.txt', encoding: '7bit', mimeType: 'text/plain' }
const interrupted = new PassThrough()
const abandoned = encrypted.upload('rust-upload', interrupted, info, () => {})
interrupted.write(Buffer.from('rust-interrupted'.repeat(700)))
await encrypted.abortUpload(abandoned)
interrupted.destroy()
await assert.rejects(abandoned.uploadPromise, { name: 'UploadAbortedError' })
assert.equal(await encrypted.getFile(abandoned.id), null)

const file = encrypted.upload(
  'rust-upload',
  Readable.from(Buffer.from('rust-published-stream-📦'.repeat(750))),
  info,
  () => {},
)
await file.uploadPromise
assert.ok(file.uploaded)
process.stdout.write(file.id)
