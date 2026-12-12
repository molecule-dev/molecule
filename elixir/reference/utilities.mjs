import * as state from '@molecule/api-staging-state'
import * as semantic from '@molecule/api-semantic-search'
import * as embeddings from '@molecule/api-ai-embeddings'
import * as vectors from '@molecule/api-ai-vector-store'
import * as validation from '@molecule/api-utilities-validation'
import { z } from 'zod'
import { writeFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
const dir = process.argv[2]
const out = {}
const s = {}
s.path = state.statePath(dir)
s.initial = await state.loadState(dir)
const snapshots = []
for (const [slug, ports] of [
  ['z', { api: 20, app: 22 }],
  ['a', { db: 23 }],
  ['2', { db: 30 }],
  ['a', { db: 24 }],
]) {
  const row = { slug, ports }
  await state.addEnvironment(dir, row)
  snapshots.push([row, await state.listEnvironments(dir), await state.getEnvironment(dir, slug)])
}
s.snapshots = snapshots
s.ports = await state.allocatePort(dir, { start: 20, end: 40 })
await assert.rejects(state.allocatePort(dir, { start: 20, end: 24 }), (e) => {
  s.error = e.message
  return true
})
await state.removeEnvironment(dir, '2')
s.final = await state.loadState(dir)
await writeFile(s.path, 'invalid')
s.corrupt = await state.loadState(dir)
out.state = s
const log = []
const record = (op, value) => {
  log.push([op, value])
}
const store = new Map()
const collection = 'demo'
const documents = [
  { id: 'one', text: 'Hi', metadata: { lang: 'en' } },
  { id: 'two', text: 'World' },
]
const embed = (t) => [t.length, 1]
const empty = await semantic.indexDocuments({ collection, documents: [] })
embeddings.setProvider({
  embed: async (v) => {
    record('embed', v)
    return { embeddings: [v.input].flat().map(embed) }
  },
  embedDocuments: async (v) => {
    record('documents', v)
    return v.map(embed)
  },
  embedQuery: async (v) => {
    record('query', v)
    return embed(v)
  },
})
let names = []
vectors.setProvider({
  listCollections: async () => names,
  createCollection: async (v) => {
    record('create', v)
    names = [v.name]
  },
  upsert: async (v) => {
    record('upsert', v)
    for (const r of v.records) store.set(r.id, r)
  },
  query: async (v) => {
    record('search', v)
    return [...store.values()].map((record) => ({ record, score: 0.9 }))
  },
  delete: async (v) => {
    record('delete', v)
    for (const id of v.ids) store.delete(id)
  },
})
const rows = [empty]
for (const model of [undefined, 'special']) {
  rows.push(await semantic.indexDocuments({ collection, documents, model }))
  rows.push(
    await semantic.search({
      collection,
      query: 'Hi',
      model,
      topK: 2,
      minScore: 0.5,
      filter: { lang: 'en' },
    }),
  )
}
await semantic.removeDocuments({ collection, ids: ['one'] })
rows.push(await semantic.search({ collection, query: 'World' }))
out.semantic = { rows, log }
const input = [
  '',
  'test',
  'a+b@x.co',
  'a@b.c',
  'a.b@x.test',
  'a..b@x.co',
  '"a b"@example.com',
  'user@[127.0.0.1]',
  'hello@example.net\n',
  'a@b',
  'a@b.é',
  '☃@example.org',
  'a@hello-world.org',
  'foo bar@host.test',
  ...'0123456789ABCDEF'.split('').map((v) => '00000000-0000-' + v + '000-8000-000000000000'),
]
out.values = input.map((v) => [
  v,
  validation.isEmail(v),
  validation.isEmail(v, true),
  validation.isUuid(v),
])
const schema = z.object({ name: z.string().trim(), tags: z.array(z.string()) })
const data = { name: ' Alice ', tags: ['hello'], extra: 1 }
const invalid = { name: 12, tags: [true] }
out.parsed = validation.validate(schema, data)
out.safe = validation.safeParse(schema, data)
out.invalid = validation.safeParse(schema, invalid).error.issues
out.valid = validation.getValidProps({ name: 'user', schema, props: data })
assert.throws(
  () => validation.getValidProps({ name: 'user', schema, props: invalid }),
  (e) => {
    out.message = e.message
    return true
  },
)
console.log(JSON.stringify(out))
