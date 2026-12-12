import { createProvider } from '@molecule/api-cache-memcached'
const servers = ['127.0.0.1:11211', '127.0.0.1:11212']
const keyPrefix = process.argv[2]
const cache = createProvider({ servers, keyPrefix })
const keys = Array.from({ length: 48 }, (_, i) => 'k' + i)
try {
  const snapshot = async () => Object.fromEntries(await cache.getMany(keys))
  const before = await snapshot()
  await cache.invalidateTag('even')
  const after = await snapshot()
  await cache.setMany(
    keys.map((key) => [key, { from: 'npm', key }]),
    { tags: ['both'], ttl: 60 },
  )
  console.log(JSON.stringify({ before, after }))
} finally {
  await cache.close()
}
