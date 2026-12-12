import { createProvider as memory } from '@molecule/api-cache-memory'
import { createProvider as redis } from '@molecule/api-cache-redis'
import { createProvider as memcached } from '@molecule/api-cache-memcached'
const [name, keyPrefix, mode] = process.argv.slice(2)
const factory = { memory, redis, memcached }[name]
const cache = factory({ keyPrefix, maxSize: 3, servers: process.env.MEMCACHED_SERVERS })
const all = async (keys) => Object.fromEntries(await cache.getMany(keys))
const result = []
try {
  if (mode === 'read') {
    result.push(await all(['ruby', 'sibling']))
    await cache.invalidateTag('ruby')
    result.push(await all(['ruby', 'sibling']))
  } else {
    await cache.setMany(
      [
        ['a', false],
        ['b', null],
        ['c', { number: 2 }],
      ],
      { tags: ['old', 'shared'], ttl: 40 },
    )
    result.push(await all(['a', 'b', 'c', 'missing']))
    await cache.set('b', 'new', { tags: ['new'] })
    await cache.invalidateTag('old')
    result.push(await all(['a', 'b', 'c']))
    await cache.set('a', 1)
    await cache.invalidateTag('shared')
    result.push(await all(['a', 'b', 'c']))
    result.push(await cache.getOrSet('a', () => 99), await cache.getOrSet('d', () => false))
    result.push(await cache.deleteMany(['b', 'd', 'missing']))
    await cache.clear()
    result.push(await cache.has('a'))
    if (name === 'memory') {
      await cache.setMany([
        ['a', 1],
        ['b', 2],
        ['c', 3],
      ])
      await cache.get('a')
      await cache.set('d', 4)
      result.push(await all(['a', 'b', 'c', 'd']))
    } else {
      await cache.set('node', { text: 'hello' }, { tags: ['node'], ttl: 60 })
      await cache.set('sibling', false, { ttl: 60 })
    }
  }
} finally {
  await cache.close()
}
console.log(JSON.stringify(result))
