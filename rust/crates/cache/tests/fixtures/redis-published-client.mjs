import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [modulePath, prefix, phase] = process.argv.slice(2)
assert.match(prefix, /^rust-[a-f0-9-]+:$/)
const { createProvider } = await import(pathToFileURL(modulePath).href)
const cache = createProvider({ keyPrefix: prefix, commandTimeout: 2_000 })
try {
  await cache.ping()
  if (phase === 'seed') {
    await cache.setMany(
      [
        ['rust-node', { writer: 'node' }],
        ['rust-delete', true],
      ],
      { tags: ['rust-shared'], ttl: 30 },
    )
  } else {
    assert.equal(phase, 'verify')
    assert.deepEqual(await cache.get('rust-native'), { writer: 'rust' })
    assert.equal(await cache.get('rust-delete'), undefined)
    await cache.invalidateTag('rust-shared')
    assert.equal(await cache.get('rust-node'), undefined)
    assert.equal(await cache.get('rust-native'), undefined)
    await cache.set('rust-node-reused', null, { ttl: 30 })
  }
} finally {
  await cache.close()
}
