import { strict as assert } from 'node:assert'
import { buffer, json } from 'node:stream/consumers'
import * as api from '@molecule/api-encryption'
import * as web from '@molecule/api-encryption-webcrypto'
import * as aes from '@molecule/api-encryption-aes'
const {
  keys: [key, next, prior],
  samples,
  streams,
  invalid,
} = await json(process.stdin)
const context = 'tenant:é'
const out = {
  format: api.ENCRYPTED_STREAM_FORMAT,
  error: api.ENCRYPTION_STREAM_ERROR_NAME,
  providers: [],
  streams: [],
  invalid: [],
}
assert.equal(api.hasProvider(), false)
try {
  api.getProvider()
} catch (e) {
  out.missing = e.message
}
for (const [i, bond] of [web, aes].entries()) {
  const provider = bond.createProvider({
    key,
    keyVersion: 3,
    priorKeys: [{ version: 7, key: prior }],
  })
  api.setProvider(provider)
  assert.equal(api.hasProvider(), true)
  assert.equal(api.getProvider(), provider)
  assert.equal(api.hasStreamEncryption(provider), !!i)
  const data = samples[i]
  const before = await api.encrypt('秘密🚴', context)
  assert.equal(await api.decrypt(data.before, context), '秘密🚴')
  await assert.rejects(api.decrypt(data.before, 'other'))
  const errors = []
  for (const f of [
    () => api.rotateKey(next, key),
    () => api.decrypt('bad'),
    () => api.decrypt(before.replace('v3', 'v4')),
    () => bond.createProvider({ key: 'bad' }),
    () => bond.createProvider({ key, keyVersion: -1 }),
    () => bond.createProvider({ key, priorKeys: [{ version: 1, key }] }),
  ]) {
    try {
      await f()
      assert.fail()
    } catch (e) {
      errors.push(e.message)
    }
  }
  await api.rotateKey(key, next)
  const after = await api.encrypt('', context)
  assert.ok(after.startsWith('v8:'))
  assert.equal(await api.decrypt(data.after, context), '')
  assert.equal(await api.decrypt(data.before, context), '秘密🚴')
  const hash = await api.hash('秘密🚴')
  const checks = []
  for (const h of [hash, hash.toUpperCase(), 'x', await api.hash('other')])
    checks.push(await api.verify('秘密🚴', h))
  out.providers.push({ before, after, hash, checks, errors })
  if (i) out.pruned = provider.pruneKeyVersions([7])
}
const provider = aes.createProvider({ key })
async function run(transform, input) {
  const output = buffer(transform)
  transform.end(input)
  return output
}
for (const { size, sealed } of streams) {
  const bytes = Buffer.alloc(size, 0x71)
  assert.deepEqual(
    await run(provider.decryptStream({ context }), Buffer.from(sealed, 'base64')),
    bytes,
  )
  out.streams.push(
    (await run(provider.encryptStream({ context, chunkBytes: 4096 }), bytes)).toString('base64'),
  )
}
for (const input of invalid) {
  try {
    await run(provider.decryptStream({ context }), Buffer.from(input, 'base64'))
    assert.fail()
  } catch (e) {
    assert.ok(api.isEncryptionStreamError(e))
    out.invalid.push([e.code, e.message])
  }
}
console.log(JSON.stringify(out))
