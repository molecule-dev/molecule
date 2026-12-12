import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
const { name, keyPrefix, phase } = JSON.parse(readFileSync(0, 'utf8'))
assert.match(keyPrefix, /^contract-[0-9a-f]{32}:$/)
const { createProvider } = await import('@molecule/api-cache-' + name)
const address = (process.env.MOLECULE_TEST_REDIS ?? '127.0.0.1:6379').split(':')
const port = Number(
  name === 'redis' ? address.at(-1) : (process.env.MOLECULE_TEST_MEMCACHED_PORT ?? 11211),
)
const c = createProvider({ host: '127.0.0.1', port, keyPrefix })
try {
  await c.ping()
  if (phase === 1) {
    assert.deepEqual(await c.get('native'), ['a\nb', '東京'])
    await c.invalidateTag('blue')
    assert.equal(await c.has('native'), false)
    await c.set('from-node', { enabled: true, number: 0 }, { tags: ['red', 'green'], ttl: 3600 })
    await c.set('rewrite', 1, { tags: ['old'] })
  } else {
    assert.equal(await c.has('from-node'), false)
    await c.invalidateTag('old')
    assert.equal(await c.get('rewrite'), 2)
    await c.invalidateTag('new')
    assert.equal(await c.has('rewrite'), false)
    assert.deepEqual(
      [...(await c.getMany(['a', 'b', 'missing']))],
      [
        ['a', 1],
        ['b', 2],
      ],
    )
    await c.setMany([
      ['a', 3],
      ['b', 4],
    ])
  }
} finally {
  await c.close()
}
console.log(JSON.stringify({ name, phase }))
