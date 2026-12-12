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
  } else if (phase === 'verify') {
    assert.deepEqual(await cache.get('rust-native'), { writer: 'rust' })
    assert.equal(await cache.get('rust-delete'), undefined)
    await cache.invalidateTag('rust-shared')
    assert.equal(await cache.get('rust-node'), undefined)
    assert.equal(await cache.get('rust-native'), undefined)
    assert.equal(await cache.getOrSet('rust-node-reused', async () => null, { ttl: 30 }), null)
  } else if (phase === 'verify-factory') {
    assert.deepEqual(
      await cache.getOrSet('rust-native-factory', async () => assert.fail('unexpected reload')),
      { writer: 'rust' },
    )
    assert.deepEqual(
      [
        ...(
          await cache.getMany(['rust-native-factory', 'rust-node-reused', 'rust-missing'])
        ).entries(),
      ],
      [
        ['rust-native-factory', { writer: 'rust' }],
        ['rust-node-reused', null],
      ],
    )
  } else {
    assert.equal(phase, 'verify-clear')
    assert.equal(await cache.has('rust-native-factory'), false)
    assert.equal(await cache.has('rust-node-reused'), false)
  }
} finally {
  await cache.close()
}
