import { createProvider as encrypted, parseEncryptedId } from '@molecule/api-uploads-encrypted'
import { createProvider as aes } from '@molecule/api-encryption-aes'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { readFileSync } from 'node:fs'
const { path, key, id, plain, info, context } = JSON.parse(readFileSync(0, 'utf8'))
process.env.FILE_UPLOAD_PATH = path
const { provider: inner } = await import('@molecule/api-uploads-filesystem')
const store = encrypted({
  inner,
  encryption: aes({ key }),
  chunkBytes: 4096,
  context: () => context,
})
const text = (await buffer(await store.getFile(id, { expectContext: context }))).toString('base64')
const file = store.upload('photo', Readable.from([Buffer.from(plain, 'base64')]), info, (e) => {
  throw e
})
await file.uploadPromise
let mismatch
try {
  await store.getFile(id, { expectContext: 'wrong' })
} catch (e) {
  mismatch = e.message
}
const parsed = [id, file.id, 'legacy', 'enc1.a.', 'enc1.!._', 'enc1..bad'].map((value) => [
  value,
  parseEncryptedId(value),
])
console.log(JSON.stringify({ text, id: file.id, size: file.size, parsed, mismatch }))
