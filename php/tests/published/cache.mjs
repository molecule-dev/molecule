import * as cache from '@molecule/api-cache'
import { createProvider } from '@molecule/api-cache-memory'
const out = [cache.hasProvider()]
try {
  cache.getProvider()
} catch (error) {
  out.push(error.message)
}
const provider = createProvider({ maxSize: 3, cleanupInterval: 0 })
cache.setProvider(provider)
out.push(cache.hasProvider(), cache.getProvider() === provider)
await provider.setMany(
  [
    ['a', 1],
    ['b', false],
    ['c', null],
  ],
  { tags: ['one', 'two'] },
)
out.push(await cache.get('a'))
await cache.set('d', 4)
out.push(await cache.has('b'), await cache.getOrSet('c', () => 7))
await cache.set('a', 2, { tags: ['two'] })
await provider.invalidateTag('one')
out.push(Object.fromEntries(await provider.getMany(['a', 'b', 'c', 'd'])))
await provider.invalidateTag('two')
out.push(await cache.has('a'), await cache.del('d'), await cache.del('d'))
await cache.set('expired', true, { ttl: -1 })
out.push(
  await cache.has('expired'),
  await cache.getOrSet('expired', () => 8),
  await cache.getOrSet('expired', () => 9),
)
out.push(await provider.deleteMany(['expired', 'expired', 'missing']))
await cache.set('clear', 1)
await provider.clear()
out.push(await cache.has('clear'))
await cache.set('close', 1)
await provider.close()
out.push(await cache.has('close'))
const { getOrSet, ...fallback } = provider
cache.setProvider(fallback)
out.push(await cache.getOrSet('new', () => 3), await cache.getOrSet('new', () => 4))
process.stdout.write(JSON.stringify(out))
