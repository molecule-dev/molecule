import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import assert from 'node:assert/strict'
const [kind, raw] = process.argv.slice(2)
const { createProvider, provider } = await import('@molecule/api-encryption-' + kind)
const key = 'ab'.repeat(32),
  next = 'cd'.repeat(32),
  prior = 'ef'.repeat(32)
const config = { key, priorKeys: [{ version: 7, key: prior }] }
const p = createProvider(config)
const { cipher, rotated, streams } = JSON.parse(raw)
const text = 'café 🌿',
  context = 'tenant'
assert.equal(await p.decrypt(cipher, context), text)
const error = async (f) => {
  try {
    await f()
  } catch (e) {
    return [e.code ?? null, e.message]
  }
  throw Error('expected rejection')
}
const output = { config: [], stream: [] }
for (const patch of [
  { key: 'bad' },
  { keyVersion: -1 },
  { keyVersion: 65536 },
  { priorKeys: [{ version: 1, key }] },
])
  output.config.push(await error(() => createProvider({ ...config, ...patch })))
output.hash = await p.hash(text)
output.verified = await Promise.all(
  [output.hash, output.hash.toUpperCase(), 'invalid'].map((d) => p.verify(text, d)),
)
output.cipher = await p.encrypt(text, context)
output.errors = await Promise.all(
  [
    () => p.decrypt('bad'),
    () => p.decrypt(cipher, 'wrong'),
    () => p.decrypt(cipher.replace('v1:', 'v3:')),
    () => p.rotateKey(next, key),
  ].map(error),
)
output.prior = await createProvider({ key: prior, keyVersion: 7 }).encrypt('old')
await p.rotateKey(key, next)
assert.equal(await p.decrypt(rotated), text)
assert.equal(await p.decrypt(cipher, context), text)
output.rotated = await p.encrypt(text)
if (kind === 'aes') {
  delete process.env.ENCRYPTION_KEY
  output.envError = await error(() => provider.encrypt(text))
  process.env.ENCRYPTION_KEY = key
  output.envCipher = await provider.encrypt(text)
  const run = (data, stream) =>
    buffer(Readable.from([data.subarray(0, 29), data.subarray(29)]).pipe(stream))
  for (const [size, b64] of streams) {
    const data = Buffer.alloc(size, 65)
    assert.deepEqual(await run(Buffer.from(b64, 'base64'), p.decryptStream({ context })), data)
    const sealed = await run(data, p.encryptStream({ context, chunkBytes: 4096 }))
    output.stream.push(sealed.toString('base64'))
  }
  const encrypted = Buffer.from(output.stream.at(-1), 'base64')
  const change = (index) => {
    const a = Buffer.from(encrypted)
    a[index] ^= 1
    return a
  }
  output.streamErrors = await Promise.all(
    [
      encrypted.subarray(0, 10),
      change(0),
      change(9),
      change(46),
      change(54),
      encrypted.subarray(0, 54 + 4112),
      change(encrypted.length - 1),
    ].map((data) => error(() => run(data, p.decryptStream({ context })))),
  )
  output.pruned = [p.pruneKeyVersions([1]), p.pruneKeyVersions()]
}
console.log(JSON.stringify(output))
