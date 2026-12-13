import * as cache from '@molecule/api-cache'
import { createProvider } from '@molecule/api-cache-memory'

const results = [cache.hasProvider()]
try {
  cache.getProvider()
} catch (error) {
  results.push(error.message)
}
const memory = createProvider({ maxSize: 2, cleanupInterval: 0 })
cache.setProvider(memory)
results.push(cache.hasProvider(), cache.getProvider() === memory)
await memory.setMany(
  [
    ['a', 1],
    ['b', 2],
  ],
  { tags: ['old'] },
)
await cache.set('a', 3, { tags: ['new'] })
results.push(await cache.has('b'), await cache.get('a'))
await cache.set('c', false)
results.push(Object.fromEntries(await memory.getMany(['a', 'b', 'c'])))
await memory.invalidateTag('old')
results.push(await cache.has('a'))
await memory.invalidateTag('new')
results.push(
  await cache.has('a'),
  await cache.getOrSet('c', () => 42),
  await cache.getOrSet('d', () => 44),
)
results.push(await memory.deleteMany(['c', 'd', 'c']), await cache.del('d'))
await cache.set('expired', 1, { ttl: -1 })
results.push(await cache.has('expired'))
await cache.set('permanent', 2, { ttl: 0 })
results.push(await cache.get('permanent'))
await memory.clear()
results.push(await cache.has('permanent'))
await memory.close()
console.log(JSON.stringify(results))
