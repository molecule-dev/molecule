import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createProvider as aes } from '@molecule/api-encryption-aes'
import { createProvider as web } from '@molecule/api-encryption-webcrypto'
import * as api from '@molecule/api-encryption'
const input = JSON.parse(readFileSync(0, 'utf8'))
const { key, next, context, plaintext, previous } = input
const result = {}
async function error(fn) {
  try {
    await fn()
  } catch (e) {
    return e.code ? [e.code, e.message] : e.message
  }
  throw new Error('Expected failure')
}
for (const [id, create] of Object.entries({ aes, web })) {
  const options = { key, keyVersion: 3, priorKeys: [{ version: 6, key: previous }] }
  const provider = create(options)
  api.setProvider(provider)
  const plain = await api.decrypt(input[id], context)
  const encrypted = await api.encrypt(plaintext, context)
  const hash = await api.hash(plaintext)
  const verified = await api.verify(plaintext, hash)
  const wrongKey = await error(() => api.rotateKey(previous, next))
  const malformed = await error(() => api.decrypt('bad'))
  const unknown = await error(() => api.decrypt(encrypted.replace('v3:', 'v2:'), context))
  await api.rotateKey(key, next)
  const rotated = await api.encrypt(plaintext, context)
  const old = await api.decrypt(input[id], context)
  const streaming = api.hasStreamEncryption(provider)
  result[id] = {
    plain,
    encrypted,
    hash,
    verified,
    wrongKey,
    malformed,
    unknown,
    rotated,
    old,
    streaming,
  }
}
const provider = aes({ key, keyVersion: 3 })
const convert = async (data, stream) => buffer(Readable.from([data]).pipe(stream))
const decrypt = async (data, aad = context) =>
  convert(data, provider.decryptStream({ context: aad }))
result.streams = []
for (const pair of input.streams) {
  const source = Buffer.from(pair.source, 'base64')
  const incoming = Buffer.from(pair.encrypted, 'base64')
  const output = await convert(source, provider.encryptStream({ context, chunkBytes: 4096 }))
  result.streams.push({
    plain: (await decrypt(incoming)).toString('base64'),
    encrypted: output.toString('base64'),
    wrong: await error(() => decrypt(output, 'wrong')),
    truncated: await error(() => decrypt(output.subarray(0, -16))),
  })
}
console.log(JSON.stringify(result))
