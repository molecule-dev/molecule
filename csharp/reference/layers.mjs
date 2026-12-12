import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createProvider as aes } from '@molecule/api-encryption-aes'
import {
  createProvider as mirror,
  encodeMirrorId,
  decodeMirrorId,
} from '@molecule/api-uploads-mirror'
import {
  createProvider as encrypt,
  encodeEncryptedId,
  parseEncryptedId,
} from '@molecule/api-uploads-encrypted'
const { directory, key, input, context, csharpId, ids } = JSON.parse(readFileSync(0, 'utf8'))
process.env.FILE_UPLOAD_PATH = directory
const { provider } = await import('@molecule/api-uploads-filesystem')
const targets = ['local', 'backup'].map((name) => ({ name, provider }))
const replicas = mirror({ targets })
const storage = encrypt({ inner: replicas, encryption: aes({ key }), chunkBytes: 4096 })
const plain = (await buffer(await storage.getFile(csharpId, { expectContext: context }))).toString(
  'base64',
)
const locations = await replicas.locate(parseEncryptedId(csharpId).innerId)
let mismatch
try {
  await storage.getFile(csharpId, { expectContext: 'wrong' })
} catch (e) {
  mismatch = [e.name, e.message]
}
await storage.deleteFile(csharpId)
const file = storage.upload(
  context,
  Readable.from([Buffer.from(input, 'base64')]),
  { filename: 'data', encoding: '7bit', mimeType: 'application/octet-stream' },
  (e) => {
    throw e
  },
)
await file.uploadPromise
const samples = [
  ...ids,
  encodeEncryptedId(context, 'file.more'),
  encodeMirrorId([
    { target: 'a', id: 'file.more' },
    { target: 'b', id: 'æ' },
  ]),
  encodeMirrorId([
    { target: 'a', id: '1' },
    { target: 'a', id: '2' },
  ]),
  encodeMirrorId([{ target: 'bad.', id: 'ok' }]),
  encodeMirrorId([]),
]
const errors = []
for (const list of [[], [targets[0], targets[0]], [{ name: 'bad.', provider }]]) {
  try {
    mirror({ targets: list })
  } catch (e) {
    errors.push(e.message)
  }
}
console.log(
  JSON.stringify({
    plain,
    locations,
    mismatch,
    id: file.id,
    errors,
    samples: samples.map((id) => ({
      id,
      mirror: decodeMirrorId(id),
      encrypted: parseEncryptedId(id),
    })),
  }),
)
