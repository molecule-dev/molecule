import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import {
  createProvider as aes,
  provider as defaultAesProvider,
  encryptionAesSecretDefinitions,
} from '@molecule/api-encryption-aes'
import { createProvider as web } from '@molecule/api-encryption-webcrypto'

const { key, other, context, strings, frames } = JSON.parse(readFileSync(0, 'utf8'))
const config = { key, keyVersion: 3, priorKeys: [{ version: 7, key: other }] }
const result = {}
async function error(fn) {
  try {
    await fn()
    throw new Error('unexpected success')
  } catch (e) {
    if (e.message === 'unexpected success') throw e
    return e.code ? [e.code, e.message] : e.message
  }
}
for (const [name, create] of Object.entries({ aes, web })) {
  const bond = create(config)
  const cases = []
  for (const { value, cipher, webCipher } of strings) {
    const hash = await bond.hash(value)
    if ((await bond.decrypt(webCipher, context)) !== (await bond.decrypt(cipher, context)))
      throw new Error('WebCrypto interop failed')
    cases.push({
      plain: await bond.decrypt(cipher, context),
      hash,
      checks: await Promise.all(
        [hash, hash.toUpperCase(), hash.slice(1), ''].map((h) => bond.verify(value, h)),
      ),
      cipher: await bond.encrypt(value, context),
    })
  }
  const errors = await Promise.all(
    [
      () => create({ key: 'bad' }),
      () => create({ key, keyVersion: 65536 }),
      () => create({ key, priorKeys: [{ version: 1, key }] }),
      () => bond.decrypt('bad'),
      () => bond.decrypt('x:::'),
      () => bond.decrypt(strings[0].cipher.replace('v3', 'v4'), context),
      () => bond.rotateKey(other, key),
      () => create({ key, keyVersion: 65535 }).rotateKey(key, other),
    ].map(error),
  )
  await bond.rotateKey(key, other)
  const rotated = await bond.encrypt('next')
  result[name] = {
    cases,
    errors,
    rotated,
    old: await bond.decrypt(strings[1].cipher, context),
    removed: bond.pruneKeyVersions?.([7]),
  }
}
async function run(input, transform) {
  return buffer(Readable.from([input.subarray(0, 7), input.subarray(7)]).pipe(transform))
}
const bond = aes({ ...config, streamChunkBytes: 4096 })
result.frames = []
for (const { input, cipher } of frames) {
  result.frames.push({
    clear: await run(Buffer.from(cipher, 'base64'), bond.decryptStream({ context })).then((x) =>
      x.toString('base64'),
    ),
    encrypted: await run(Buffer.from(input, 'base64'), bond.encryptStream({ context })).then((x) =>
      x.toString('base64'),
    ),
  })
}
const sample = Buffer.from(frames.at(-1).cipher, 'base64')
const flip = (i) => {
  const x = Buffer.from(sample)
  x[i] ^= 1
  return x
}
// Swap chunk 0 (bytes 54..54+4112) and chunk 1 (bytes 54+4112..54+8224)
const swapped = Buffer.from(sample)
sample.copy(swapped, 54, 54 + 4112, 54 + 8224)
sample.copy(swapped, 54 + 4112, 54, 54 + 4112)

result.failures = []
for (const data of [
  flip(0),
  flip(9),
  flip(10),
  flip(20),
  flip(46),
  flip(58),
  flip(sample.length - 1),
  sample.subarray(0, 19),
  sample.subarray(0, 54),
  sample.subarray(0, 54 + 4112),
  swapped,
]) {
  result.failures.push({
    data: data.toString('base64'),
    failure: await error(() => run(data, bond.decryptStream({ context }))),
  })
}

// Extended AES edge cases
delete process.env.ENCRYPTION_KEY
const missingEnvError = await error(() => defaultAesProvider.encrypt('hello'))
const aesEdgeErrors = await Promise.all(
  [
    () => aes({ key, keyVersion: -1 }),
    () => aes({ key, priorKeys: [{ version: -1, key: other }] }),
    () => aes({ key, priorKeys: [{ version: 65536, key: other }] }),
    () => bond.rotateKey(key, 'not-hex'),
    () => bond.rotateKey('not-hex', other),
    () => bond.encryptStream({ chunkBytes: 4095 }),
    () => bond.encryptStream({ chunkBytes: 16777217 }),
  ].map(error),
)
const multibyteVerify = await bond.verify('hello', 'é'.repeat(64))

// Per-call chunkBytes + null/undefined context stream + stream across rotateKey/priorKeys/pruneKeyVersions
const nullCtxPlain = Buffer.from('null-context-stream-payload-0123456789')
const nullCtxEncrypted = await run(nullCtxPlain, bond.encryptStream({ chunkBytes: 8192 }))
const nullCtxDecrypted = await run(nullCtxEncrypted, bond.decryptStream())

const rotateBond = aes({
  key,
  keyVersion: 1,
  priorKeys: [{ version: 0, key: other }],
  streamChunkBytes: 4096,
})
const preRotateStream = await run(
  Buffer.from('before-rotation'),
  rotateBond.encryptStream({ context }),
)
const priorBond = aes({ key: other, keyVersion: 0, streamChunkBytes: 4096 })
const priorStream = await run(Buffer.from('from-prior-key'), priorBond.encryptStream({ context }))
const thirdKey = Array.from({ length: 16 }, (_, i) => i.toString(16))
  .join('')
  .repeat(4)
await rotateBond.rotateKey(key, thirdKey)
const postRotateStream = await run(
  Buffer.from('after-rotation'),
  rotateBond.encryptStream({ context }),
)
const streamAfterRotate = {
  prior: (await run(priorStream, rotateBond.decryptStream({ context }))).toString('utf8'),
  pre: (await run(preRotateStream, rotateBond.decryptStream({ context }))).toString('utf8'),
  post: (await run(postRotateStream, rotateBond.decryptStream({ context }))).toString('utf8'),
}
const prunedVersions = rotateBond.pruneKeyVersions([1])
const prunedPriorError = await error(() => run(priorStream, rotateBond.decryptStream({ context })))

result.aesExtended = {
  missingEnvError,
  secrets: encryptionAesSecretDefinitions,
  errors: aesEdgeErrors,
  multibyteVerify,
  nullCtxEncrypted: nullCtxEncrypted.toString('base64'),
  nullCtxDecrypted: nullCtxDecrypted.toString('utf8'),
  nullCtxChunkSize: nullCtxEncrypted.readUInt32BE(10),
  streamAfterRotate,
  prunedVersions,
  prunedPriorError,
}

console.log(JSON.stringify(result))
