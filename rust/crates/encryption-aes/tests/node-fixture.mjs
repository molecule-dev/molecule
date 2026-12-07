import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import {
  createDecryptStream,
  createEncryptStream,
} from '../../../../packages/api/bonds/encryption/aes/src/stream.ts'

const input = JSON.parse(
  await Array.fromAsync(process.stdin.setEncoding('utf8')).then((chunks) => chunks.join('')),
)
const { context, field, stream, text, version, chunkBytes } = input
const key = Buffer.from(input.key, 'hex')
const iv = randomBytes(12)
const encrypt = createCipheriv('aes-256-gcm', key, iv)
encrypt.setAAD(Buffer.from(context))
const fieldBody = Buffer.concat([encrypt.update(text), encrypt.final()])
const nodeField = [
  `v${version}`,
  iv.toString('hex'),
  encrypt.getAuthTag().toString('hex'),
  fieldBody.toString('hex'),
].join(':')

const [, rustIv, rustTag, rustCiphertext] = field.split(':')
const decrypt = createDecipheriv('aes-256-gcm', key, Buffer.from(rustIv, 'hex'))
decrypt.setAuthTag(Buffer.from(rustTag, 'hex'))
decrypt.setAAD(Buffer.from(context))
const openedField = Buffer.concat([
  decrypt.update(Buffer.from(rustCiphertext, 'hex')),
  decrypt.final(),
]).toString()

async function collect(bytes, transform) {
  const chunks = []
  await pipeline(Readable.from([bytes]), transform, async (source) => {
    for await (const chunk of source) chunks.push(chunk)
  })
  return Buffer.concat(chunks)
}

const nodeStream = await collect(
  Buffer.from(text),
  createEncryptStream({ key, version, chunkBytes, context }),
)
const openedStream = await collect(
  Buffer.from(stream, 'hex'),
  createDecryptStream({ context, resolveKey: (value) => (value === version ? key : undefined) }),
)
process.stdout.write(
  JSON.stringify({
    nodeField,
    nodeStream: nodeStream.toString('hex'),
    openedField,
    openedStream: openedStream.toString(),
  }),
)
