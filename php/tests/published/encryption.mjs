import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import * as core from '@molecule/api-encryption'
import { createProvider as aes } from '@molecule/api-encryption-aes'
import { createProvider as web } from '@molecule/api-encryption-webcrypto'
const { key, prior, next, fields, streams, context } = JSON.parse(readFileSync(0, 'utf8'))
const config = { key, keyVersion: 2, priorKeys: [{ version: 4, key: prior }] }
const results = {}
const failure = async (fn) => {
  try {
    await fn()
  } catch (error) {
    return error.message
  }
  throw new Error('Failure expected')
}
results.missing = await failure(core.getProvider)
for (const [name, create] of Object.entries({ aes, web })) {
  const p = create(config)
  core.setProvider(p)
  const digest = await core.hash(context)
  const probes = [
    core.hasProvider(),
    core.getProvider() === p,
    core.hasStreamEncryption(p),
    digest,
    await core.verify(context, digest),
    await core.verify('other', digest),
    await failure(() => core.decrypt('invalid')),
    await failure(() => core.rotateKey(prior, next)),
  ]
  const opened = await Promise.all(fields.map((item) => core.decrypt(item, context)))
  const encrypted = await Promise.all(opened.map((text) => core.encrypt(text, context)))
  await core.rotateKey(key, next)
  probes.push(await core.decrypt(encrypted[0], context))
  const rotated = await core.encrypt('rotation', context)
  if (name === 'aes')
    probes.push(p.pruneKeyVersions([4]), await failure(() => core.decrypt(encrypted[0], context)))
  results[name] = { probes, opened, encrypted, rotated }
}
const p = aes(config)
const run = async (input, transform) => buffer(Readable.from([input]).pipe(transform))
results.streams = []
for (const data of streams) {
  const bytes = Buffer.from(data, 'base64')
  const plain = await run(bytes, p.decryptStream({ context }))
  const sealed = await run(plain, p.encryptStream({ context, chunkBytes: 4096 }))
  results.streams.push([plain.toString('base64'), sealed.toString('base64')])
}
process.stdout.write(JSON.stringify(results))
