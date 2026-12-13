import { text as readStdin } from 'node:stream/consumers'
import { createServer } from 'node:net'
import assert from 'node:assert/strict'

const { name, keyPrefix, siblingPrefix, phase, closedPort } = JSON.parse(
  await readStdin(process.stdin),
)
assert.match(keyPrefix, /^contract-[0-9a-f]{32}:$/)
const { createProvider } = await import('@molecule/api-cache-' + name)

if (phase === 4) {
  let targetPort = closedPort
  if (!targetPort) {
    const srv = createServer()
    await new Promise((r) => srv.listen(0, '127.0.0.1', r))
    targetPort = srv.address().port
    await new Promise((r) => srv.close(r))
  }
  const down = createProvider(
    name === 'redis'
      ? {
          host: '127.0.0.1',
          port: targetPort,
          keyPrefix,
          maxRetriesPerRequest: 0,
          enableOfflineQueue: false,
          commandTimeout: 500,
        }
      : {
          host: '127.0.0.1',
          port: targetPort,
          keyPrefix,
          options: { retries: 0, failures: 0, timeout: 300, reconnect: 100 },
        },
  )
  const outcome = {}
  try {
    outcome.get = (await down.get('k')) ?? null
    outcome.has = await down.has('k')
    outcome.getManySize = (await down.getMany(['a', 'b'])).size
    try {
      outcome.delete = await down.delete('k')
    } catch {
      outcome.delete = 'threw'
    }
    try {
      await down.invalidateTag('t')
      outcome.invalidateTag = 'ok'
    } catch {
      outcome.invalidateTag = 'threw'
    }
    try {
      await down.set('k', 1)
      outcome.set = 'ok'
    } catch {
      outcome.set = 'threw'
    }
    try {
      await down.clear()
      outcome.clear = 'ok'
    } catch {
      outcome.clear = 'threw'
    }
    try {
      await down.ping()
      outcome.ping = 'ok'
    } catch {
      outcome.ping = 'threw'
    }
  } finally {
    await down.close().catch(() => {})
  }
  console.log(JSON.stringify({ name, phase, outcome }))
  process.exit(0)
}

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
  } else if (phase === 2) {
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
  } else if (phase === 3) {
    assert.equal(await c.get('long-ttl'), 'still-alive')
    assert.equal(await c.get('plain-raw'), 'hello plain world')
    let calls = 0
    assert.equal(
      await c.getOrSet('zero-val', async () => {
        calls++
        return 0
      }),
      0,
    )
    assert.equal(
      await c.getOrSet('zero-val', async () => {
        calls++
        return 99
      }),
      0,
    )
    assert.equal(calls, 1)
    await c.invalidateTag('ephemeral')
    assert.equal(await c.get('detached'), 'survivor')
    assert.match(siblingPrefix, /^contract-[0-9a-f]{32}:$/)
    const sibling = createProvider({ host: '127.0.0.1', port, keyPrefix: siblingPrefix })
    try {
      await sibling.set('victim', 'gone', { tags: ['sib'] })
      await sibling.clear()
      assert.equal(await sibling.has('victim'), false)
      assert.equal(await c.get('keep-me'), 'intact')
    } finally {
      await sibling.close()
    }
  }
} finally {
  await c.close()
}
console.log(JSON.stringify({ name, phase }))
