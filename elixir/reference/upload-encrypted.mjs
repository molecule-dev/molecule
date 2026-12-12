import {
  createProvider,
  parseEncryptedId,
  encodeEncryptedId,
} from '@molecule/api-uploads-encrypted'
import { createProvider as aes } from '@molecule/api-encryption-aes'
import { provider as inner } from '@molecule/api-uploads-filesystem'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createHash } from 'node:crypto'
const config = { inner, encryption: aes({ key: 'ab'.repeat(32) }), chunkBytes: 4096 }
const p = createProvider(config)
const context = 'résumé'
const data = Buffer.alloc(9123, 65)
const info = { filename: 'sample', encoding: '7bit', mimeType: 'application/octet-stream' }
const file = p.upload(context, Readable.from([data]), info, () => {})
await file.uploadPromise
const bytes = await buffer(await p.getFile(process.argv[2], { expectContext: context }))
const digest = createHash('sha256').update(bytes).digest('hex')
const ids = [
  file.id,
  process.argv[2],
  encodeEncryptedId('🙂', 'a.b.c'),
  'enc1.',
  'enc1..id',
  'enc1.bad!.id',
  'enc1.aA.',
  'legacy',
].map((id) => [id, parseEncryptedId(id), p.isEncryptedId(id)])
const errors = []
for (const patch of [{ context: () => '' }, { encryption: {} }]) {
  const f = createProvider({ ...config, ...patch }).upload(
    'x',
    Readable.from([data]),
    info,
    () => {},
  )
  try {
    await f.uploadPromise
  } catch (e) {
    errors.push([e.name, e.message])
  }
}
try {
  await p.getFile(file.id, { expectContext: 'other' })
} catch (e) {
  errors.push([e.name, e.message])
}
console.log(
  JSON.stringify({ ids, errors, digest, id: file.id, size: file.size, uploaded: file.uploaded }),
)
