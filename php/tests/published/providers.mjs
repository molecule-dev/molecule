import { createProvider as memory } from '@molecule/api-queue-memory'
import { createEnvProvider } from '@molecule/api-secrets-env'

const [kind, keyPrefix] = process.argv.slice(2)
async function cacheContract() {
  const pkg =
    kind === 'redis'
      ? await import('@molecule/api-cache-redis')
      : await import('@molecule/api-cache-memcached')
  const cache = pkg.createProvider({ keyPrefix })
  try {
    await cache.setMany(
      [
        ['a', { n: 1 }],
        ['b', false],
      ],
      { ttl: 60, tags: ['t'] },
    )
    const first = Object.fromEntries(await cache.getMany(['missing', 'a', 'b']))
    await cache.set('a', { n: 1 }, { ttl: 60, tags: ['other'] })
    await cache.invalidateTag('t')
    const second = [await cache.has('a'), await cache.has('b'), await cache.get('a')]
    await cache.invalidateTag('other')
    return [
      first,
      second,
      await cache.has('a'),
      await cache.getOrSet('a', async () => 42),
      await cache.getOrSet('a', async () => 99),
      await cache.deleteMany(['a', 'b']),
    ]
  } finally {
    await cache.clear()
    await cache.close()
  }
}

async function queueContract() {
  const provider = memory()
  try {
    const queue = provider.queue('contracts')
    const sent = await queue.send({ id: 'job', body: { ok: true }, attributes: { attempt: 1 } })
    const [item] = await queue.receive()
    const result = [
      sent,
      item.id,
      item.body,
      item.attributes,
      item.receiveCount,
      await queue.size(),
      await queue.receive(),
    ]
    await item.nack()
    const [next] = await queue.receive()
    await item.ack()
    result.push(next.receiveCount, await queue.size())
    await next.ack()
    result.push(await queue.size(), await provider.listQueues())
    return result
  } finally {
    await provider.close()
  }
}

async function secretsContract() {
  const secrets = createEnvProvider({ path: '.mlcl-nonexistent-env' })
  return [
    await secrets.isAvailable(),
    await secrets.get('MLCL_CONTRACT_FIELD'),
    await secrets.get('MLCL_CONTRACT_MISSING'),
    await secrets.getMany(['MLCL_CONTRACT_FIELD']),
  ]
}

const result =
  kind === 'memory'
    ? await queueContract()
    : kind === 'env'
      ? await secretsContract()
      : await cacheContract()
process.stdout.write(JSON.stringify(result))
