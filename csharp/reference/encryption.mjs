import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createProvider as aes } from '@molecule/api-encryption-aes'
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
]) {
  result.failures.push({
    data: data.toString('base64'),
    failure: await error(() => run(data, bond.decryptStream({ context }))),
  })
}
console.log(JSON.stringify(result))
