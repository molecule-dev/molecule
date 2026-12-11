import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, endpoint, collectionPrefix] = process.argv.slice(2)
const url = new URL(endpoint)
assert.ok(['http:', 'https:'].includes(url.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname))
assert.ok(!url.username && !url.password && !url.search && !url.hash && url.pathname === '/')
assert.match(collectionPrefix, /^rust-chroma-[a-f0-9]{32}-$/)
const { createProvider } = await import(pathToFileURL(module))
const store = createProvider({
  host: url.hostname,
  port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
  ssl: url.protocol === 'https:',
  collectionPrefix,
})
let stage = 'list'

try {
  assert.deepEqual(await store.listCollections(), ['disposable', 'native'])
  stage = 'published-duplicate'
  await assert.rejects(store.createCollection({ name: 'native', dimension: 3, metric: 'cosine' }))
  stage = 'fetch-native'
  const initial = await store.fetch({ collection: 'native', ids: ['rust-native', 'rust-missing'] })
  assert.equal(initial.length, 1)
  assert.equal(initial[0].content, 'rust-source text')
  stage = 'update-native'
  await store.upsert({
    collection: 'native',
    records: [
      {
        id: 'rust-published',
        embedding: [0, 1, 0],
        metadata: { enabled: false, rank: 7, labels: ['rust-ignored-array'] },
        content: 'rust published content',
      },
    ],
  })
  await store.delete({ collection: 'native', ids: ['rust-native-drop'] })
  const publishedOnNative = await store.fetch({ collection: 'native', ids: ['rust-published'] })
  assert.deepEqual(publishedOnNative[0].metadata, { enabled: false, rank: 7 })
  stage = 'query-native'
  const nativeQuery = await store.query({ collection: 'native', embedding: [1, 0, 0], topK: 10 })
  assert.deepEqual(
    nativeQuery.map(({ record }) => record.id),
    ['rust-native', 'rust-published'],
  )
  stage = 'create-published'
  await store.createCollection({ name: 'published', dimension: 3, metric: 'euclidean' })
  await store.upsert({
    collection: 'published',
    records: [
      {
        id: 'rust-published-main',
        embedding: [2, 0, 0],
        metadata: { rank: 4, enabled: true },
        content: 'rust Euclidean source',
      },
      {
        id: 'rust-published-secondary',
        embedding: [1, 2, 0],
        metadata: { rank: 2, enabled: false },
      },
    ],
  })
  stage = 'query-published'
  const publishedQuery = await store.query({
    collection: 'published',
    embedding: [2, 0, 0],
    minScore: 0.99,
    filter: [{ field: 'rank', operator: 'gte', value: 4 }],
  })
  assert.equal(publishedQuery.length, 1)
  assert.equal(publishedQuery[0].record.id, 'rust-published-main')
  stage = 'delete-disposable'
  await store.deleteCollection('disposable')
  assert.deepEqual(await store.listCollections(), ['native', 'published'])
  process.stdout.write(JSON.stringify({ initial, nativeQuery, publishedOnNative, publishedQuery }))
} catch {
  process.stderr.write(`rust-chroma-check-${stage}\n`)
  process.exitCode = 1
}
