import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [modulePath, keyPrefix, phase] = process.argv.slice(2)
assert.ok(keyPrefix.startsWith('rust-'))
const { createProvider } = await import(pathToFileURL(modulePath).href)
const cache = createProvider({ keyPrefix })
const options = { ttl: 30, tags: ['rust-shared'] }
let step = 10

try {
  if (phase === 'seed') {
    step = 11
    await cache.set('rust-node', { writer: 'node' }, options)
    step = 12
    await cache.set('rust-replace', 'before', options)
  } else if (phase === 'verify') {
    step = 21
    assert.deepEqual(await cache.get('rust-native'), { writer: 'rust' })
    step = 22
    assert.equal(await cache.get('rust-replace'), 'after')
    step = 23
    await cache.invalidateTag('rust-shared')
    step = 24
    assert.equal(await cache.has('rust-native'), false)
    step = 25
    assert.equal(await cache.has('rust-node'), false)
    step = 26
    assert.equal(await cache.get('rust-replace'), 'after')
    step = 27
    await cache.clear()
    step = 28
    await cache.set('rust-after-clear', ['node', 2], { ttl: 30 })
  } else if (phase === 'cluster-exchange') {
    const entries = Array.from({ length: 48 }, (_, index) => [
      `rust-batch-${index}`,
      { index, text: '雪' },
    ])
    const keys = entries.map(([key]) => key)
    step = 31
    assert.deepEqual(Object.fromEntries(await cache.getMany(keys)), Object.fromEntries(entries))
    step = 32
    await cache.invalidateTag('rust-batch-tag')
    assert.equal((await cache.getMany(keys)).size, 0)
    step = 33
    await cache.setMany(
      [
        ['rust-node-object', { writer: 'node' }],
        ['rust-node-null', null],
      ],
      { ...options, tags: ['rust-node-tag'] },
    )
  } else if (phase === 'cluster-after-clear') {
    step = 41
    assert.equal(await cache.has('rust-keep'), false)
    assert.equal(await cache.has('rust-node-object'), false)
    assert.equal(await cache.has('rust-node-null'), false)
    step = 42
    await cache.set('rust-after-clear', ['node', 2], { ttl: 30 })
  } else {
    throw new Error('Unknown Memcached fixture phase')
  }
} catch {
  process.exitCode = step
} finally {
  await cache.close()
}
