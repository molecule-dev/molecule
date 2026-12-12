import { createProvider, provider } from '@molecule/api-cache-memory'
import assert from 'node:assert/strict'
let time = 100000
Date.now = () => time
const c = createProvider({ maxSize: 3, defaultTtl: 2, cleanupInterval: 0 })
const result = []
const snapshot = async () => result.push([...(await c.getMany(['a', 'b', 'c', 'd', 'zero', 'e']))])
await c.setMany(
  [
    ['a', 1],
    ['b', 2],
    ['c', 3],
  ],
  { tags: ['first', 'all'] },
)
result.push(await c.get('a'), await c.has('b'))
await c.set('d', 4, { tags: ['second', 'all'] })
await snapshot()
await c.set('a', 5, { tags: ['second'], ttl: 0 })
await c.invalidateTag('first')
await snapshot()
time += 2000
result.push(await c.has('d'), await c.has('a'))
let count = 0
for (let i = 0; i < 2; i++)
  result.push(
    await c.getOrSet('zero', async () => {
      count++
      return 0
    }),
  )
result.push(count)
await c.set('e', 6, { ttl: -1 })
result.push(await c.get('e'), await c.delete('e'))
result.push(await c.deleteMany(['zero', 'zero', 'a']))
await snapshot()
await c.set('a', 1)
await c.clear()
await snapshot()
await c.set('b', 2)
await c.close()
await snapshot()
await provider.set('test', 1)
assert.equal(await provider.get('test'), 1)
await provider.close()
console.log(JSON.stringify(result))
