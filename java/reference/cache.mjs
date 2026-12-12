import * as cache from '@molecule/api-cache'
import { createProvider } from '@molecule/api-cache-memory'
import { strict as assert } from 'node:assert'
const [name, keyPrefix] = process.argv.slice(2)
if (name) {
  const bond = await import('@molecule/api-cache-' + name)
  const client = bond.createProvider({ keyPrefix })
  try {
    const value = { source: 'java', items: [true, 42, 'café'] }
    assert.deepEqual(await client.get('exchange'), value)
    await client.invalidateTag('java')
    assert.equal(await client.has('exchange'), false)
    await client.set(
      'exchange',
      { ...value, source: 'node' },
      { ttl: 31536000, tags: ['node', 'alternate'] },
    )
    await client.set('rewritten', 'old', { tags: ['node'] })
    await client.set('rewritten', 'fresh', { ttl: 30 })
  } finally {
    await client.close()
  }
} else {
  let now = 100000
  Date.now = () => now
  const rows = [cache.hasProvider()]
  try {
    cache.getProvider()
  } catch (e) {
    rows.push(e.message)
  }
  const client = createProvider({ maxSize: 2, defaultTtl: 2, cleanupInterval: 0 })
  cache.setProvider(client)
  rows.push(cache.hasProvider(), cache.getProvider() === client)
  await cache.set('a', 1)
  await cache.set('b', 2)
  rows.push(await cache.has('b'), await cache.get('a'))
  await cache.set('c', 3, { tags: ['topic'] })
  rows.push(Object.fromEntries(await client.getMany(['a', 'b', 'c'])))
  await cache.set('c', 4, { ttl: 0, tags: ['other'] })
  await client.invalidateTag('topic')
  now += 2000
  rows.push(await cache.has('a'), await cache.get('c'))
  await client.invalidateTag('other')
  rows.push(await cache.has('c'))
  let calls = 0
  const factory = async () => ++calls
  rows.push(
    await cache.getOrSet('key', factory),
    await cache.getOrSet('key', factory),
    calls,
    await cache.del('key'),
    await cache.del('key'),
  )
  await client.setMany(
    [
      ['a', 1],
      ['b', 2],
    ],
    { tags: ['both'] },
  )
  rows.push(await client.deleteMany(['b', 'b', 'missing']))
  await client.clear()
  rows.push(await client.has('a'))
  await client.close()
  console.log(JSON.stringify(rows))
}
