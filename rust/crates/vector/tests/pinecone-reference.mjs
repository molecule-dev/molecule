import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

let stage = 'endpoint'
try {
  const [modulePath, url, phase] = process.argv.slice(2)
  const endpoint = new URL(url)
  assert.equal(endpoint.protocol, 'http:')
  assert.equal(endpoint.hostname, '127.0.0.1')
  assert.equal(endpoint.href, `${endpoint.origin}/`)
  const fetch = globalThis.fetch
  globalThis.fetch = (input, init) => {
    const request = new Request(input, init)
    const source = new URL(request.url)
    assert.ok(source.origin === 'https://api.pinecone.io' || source.origin === endpoint.origin)
    const target = new URL(endpoint)
    target.pathname = source.pathname
    target.search = source.search
    return fetch(new Request(target, request), {
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    })
  }

  stage = 'provider'
  const { createProvider } = await import(pathToFileURL(modulePath))
  const provider = createProvider({
    apiKey: 'fixture-pinecone-key',
    indexPrefix: 'rust-',
    waitUntilReady: false,
  })
  const collection = 'fixtures'

  if (phase === 'write') {
    stage = 'create'
    await provider.createCollection({ name: collection, dimension: 3, metric: 'euclidean' })
    stage = 'list'
    assert.deepEqual(await provider.listCollections(), [collection])
    stage = 'upsert'
    const records = Array.from({ length: 101 }, (_, rank) => ({
      id: `rust-record-${rank}`,
      embedding: [1, 2, 3],
      metadata: { category: 'rust-fixture', tag: ['rust-first', 'rust-second'], rank },
      content: `Fixture content ${rank}`,
    }))
    await provider.upsert({ collection, records })
    stage = 'query'
    const results = await provider.query({
      collection,
      embedding: [1, 2, 3],
      minScore: 0.45,
      filter: [
        { field: 'category', operator: 'eq', value: 'rust-fixture' },
        { field: 'rank', operator: 'gte', value: 2 },
      ],
    })
    assert.deepEqual(results, [{ record: records[2], score: 0.5 }])
    stage = 'fetch'
    assert.deepEqual(
      await provider.fetch({ collection, ids: ['rust-record-100', 'rust-missing'] }),
      [records[100]],
    )
    stage = 'delete-record'
    await provider.delete({ collection, ids: ['rust-record-100'] })
    assert.deepEqual(await provider.fetch({ collection, ids: ['rust-record-100'] }), [])
    process.stdout.write(JSON.stringify({ results }))
  } else {
    stage = 'read-native'
    assert.equal(phase, 'read-and-delete')
    const records = await provider.fetch({ collection, ids: ['rust-native-record'] })
    assert.equal(records.length, 1)
    stage = 'delete-collection'
    await provider.deleteCollection(collection)
    assert.deepEqual(await provider.listCollections(), [])
    process.stdout.write(JSON.stringify({ records }))
  }
} catch {
  process.stderr.write(`rust-pinecone-check-${stage}\n`)
  process.exitCode = 1
}
