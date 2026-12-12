import * as stage from '@molecule/api-staging-state'
import * as breach from '@molecule/api-breach-check'
import * as semantic from '@molecule/api-semantic-search'
import * as ai from '@molecule/api-ai-embeddings'
import * as vectors from '@molecule/api-ai-vector-store'
import { provider } from '@molecule/api-ai-vector-store-memory'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
const root = await mkdtemp(join(tmpdir(), 'mol-stage-'))
const staging = []
try {
  const path = stage.statePath(root)
  staging.push(relative(root, path), await stage.loadState(root))
  await stage.addEnvironment(root, { slug: 'ruby', ports: { api: 9000, app: 9002, db: 9004 } })
  staging.push(
    await readFile(path, 'utf8'),
    await stage.allocatePort(root, { start: 9000, end: 9005 }),
  )
  try {
    await stage.allocatePort(root, { start: 9000, end: 9004 })
  } catch (e) {
    staging.push(e.message)
  }
  await stage.addEnvironment(root, { slug: 'ruby', ports: { api: 9001 } })
  staging.push(await stage.getEnvironment(root, 'ruby'), await stage.listEnvironments(root))
  await stage.removeEnvironment(root, 'ruby')
  staging.push(await stage.listEnvironments(root))
  await writeFile(path, 'bad json')
  staging.push(await stage.loadState(root))
} finally {
  await rm(root, { force: true, recursive: true })
}
const checks = []
const sample = 'example-fixture-東京'
const parts = breach.sha1Split(sample)
const body = 'bad\r\n' + parts.suffix.toLowerCase() + ':12\r\n'
const store = new Map()
const cache = {
  get: (k) => store.get(k),
  set: (k, v, t) => {
    checks.push([k, t])
    store.set(k, v)
  },
}
const fetch = async (url, { method, headers }) => {
  checks.push([url, method, headers])
  return new Response(body)
}
for (const options of [
  {},
  {},
  { padding: false, apiUrl: 'https://example.test///', userAgent: 'test', cacheTtlMs: 10 },
]) {
  checks.push(await breach.checkPassword(sample, { cache, fetch, ...options }))
}
for (const text of ['0', '-1', ' 003 ', 'bad', '12x'])
  checks.push(breach.findCountForSuffix(parts.suffix + ':' + text, parts.suffix))
try {
  await breach.checkPassword(sample, {
    fetch: async () => new Response('', { status: 503, statusText: 'Unavailable' }),
  })
} catch (e) {
  checks.push(e.message)
}
const collection = 'docs',
  documents = [
    { id: 'one', text: 'red', metadata: { color: 'red' } },
    { id: 'two', text: 'blue' },
  ]
const trace = [await semantic.indexDocuments({ collection, documents: [] })]
const vector = (t) => (t === 'red' ? [1, 0] : [0, 1])
ai.setProvider({
  embedDocuments: async (texts) => texts.map(vector),
  embedQuery: async (text) => vector(text),
  embed: async ({ input, model }) => {
    trace.push([input, model])
    return { embeddings: [input].flat().map(vector) }
  },
})
vectors.setProvider(provider)
for (const model of [undefined, 'custom']) {
  trace.push(await semantic.indexDocuments({ collection, documents, model }))
  trace.push(await semantic.search({ collection, query: 'red', model, topK: 1 }))
  trace.push(
    await semantic.search({
      collection,
      query: 'blue',
      filter: [{ field: 'color', operator: 'eq', value: 'red' }],
    }),
  )
  await semantic.removeDocuments({ collection, ids: ['one'] })
  trace.push(await semantic.search({ collection, query: 'red', minScore: 0.1 }))
}
console.log(JSON.stringify({ staging, sample, parts, checks, documents, trace }))
