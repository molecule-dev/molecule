import { text as readStdin } from 'node:stream/consumers'
import assert from 'node:assert/strict'
const input = JSON.parse(await readStdin(process.stdin))

if (input.mode === 'stub') {
  const { createProvider: createMeili } = await import('@molecule/api-search-meilisearch')
  const { createProvider: createTypesense } = await import('@molecule/api-search-typesense')
  const out = {}

  try {
    createMeili({ host: input.meiliHost, taskTimeoutMs: -1 })
    assert.fail('expected negative taskTimeoutMs to throw')
  } catch (e) {
    out.meiliNegativeTimeout = e.message
  }

  const meiliZero = createMeili({ host: input.meiliHost, apiKey: '', taskTimeoutMs: 0 })
  await meiliZero.index('delayed', 'd1', { title: 'ok' })
  out.meiliZeroTimeout = true

  const meiliShort = createMeili({ host: input.meiliHost, apiKey: '', taskTimeoutMs: 50 })
  await assert.rejects(meiliShort.index('slow', 'd1', { title: 'ok' }), (e) => {
    out.meiliTimeoutExceeded = e.message
    return true
  })

  const meiliDefault = createMeili({ host: input.meiliHost, apiKey: '' })
  await assert.rejects(meiliDefault.index('http500', 'd1', { title: 'ok' }), (e) => {
    out.meiliHttp500 = e.message
    return true
  })
  await assert.rejects(meiliDefault.index('failedtask', 'd1', { title: 'ok' }), (e) => {
    out.meiliTaskFailed = e.message
    return true
  })
  await assert.rejects(meiliDefault.index('canceledtask', 'd1', { title: 'ok' }), (e) => {
    out.meiliTaskCanceled = e.message
    return true
  })

  const failUrl = new URL(input.tsFailHost)
  const goodUrl = new URL(input.tsGoodHost)
  const ts = createTypesense({
    nodes: [
      { host: failUrl.hostname, port: Number(failUrl.port), protocol: 'http' },
      { host: goodUrl.hostname, port: Number(goodUrl.port), protocol: 'http' },
    ],
    apiKey: '',
    connectionTimeoutSeconds: 5,
    numRetries: 3,
  })
  out.typesenseFailover = await ts.getDocument('items', 'doc1')

  await assert.rejects(
    ts.bulkIndex('shortimport', [
      { id: '1', document: { title: 'a' } },
      { id: '2', document: { title: 'b' } },
    ]),
    (e) => {
      out.typesenseIncompleteImport = e.message
      return true
    },
  )

  console.log(JSON.stringify(out))
  process.exit(0)
}

const { name, index } = input
assert.match(index, /^contract[a-f0-9]{32}$/)
const { createProvider } = await import('@molecule/api-search-' + name)
const meili = name === 'meilisearch'
const host = process.env.MOLECULE_TEST_MEILISEARCH
const url = new URL(process.env.MOLECULE_TEST_TYPESENSE)
const search = createProvider(
  meili
    ? { host, apiKey: '' }
    : {
        nodes: [{ host: url.hostname, port: Number(url.port), protocol: 'http' }],
        apiKey: process.env.MOLECULE_TEST_TYPESENSE_KEY,
      },
)
const schema = {
  fields: {
    title: 'text',
    group: 'keyword',
    price: 'number',
    active: 'boolean',
    createdAt: 'date',
    location: 'geo',
  },
  searchableFields: ['title'],
  filterableFields: ['group', 'price', 'active'],
  sortableFields: ['price', 'createdAt', 'location'],
}
const docs = [
  {
    id: 'one',
    document: {
      title: 'Lunar <stone> & gold',
      group: 'blue',
      price: 1,
      active: true,
      createdAt: 1700000000,
      location: [37.7749, -122.4194],
    },
  },
  {
    id: 'two',
    document: {
      title: 'Lunar orbit',
      group: 'a && b (1, 2) "q" \\ s',
      price: 2.5,
      active: false,
      createdAt: 1700000100,
      location: [40.7128, -74.006],
    },
  },
]
const queries = [
  { text: 'lunar' },
  { text: '' },
  { text: '   ' },
  { text: 'lunar', page: 2, perPage: 1, sort: [{ field: 'price', direction: 'desc' }] },
  { text: '', sort: [{ field: 'createdAt', direction: 'desc' }] },
  { text: 'lunar', highlight: true, filters: { group: 'blue' }, facets: ['group'] },
  { text: '', filters: { group: 'a && b (1, 2) "q" \\ s' } },
  { text: '', filters: { active: true } },
  { text: '', filters: { active: false } },
  { text: '', filters: { price: 2.5 } },
  { text: 'absent' },
  { text: 'lunar', perPage: 0 },
  { text: 'lunar', perPage: 300 },
]
const noSchemaIndex = index + 'noschema'
const missingIndex = index + 'missing'
const result = {}
await search.createIndex(index, schema)
await search.createIndex(noSchemaIndex)
try {
  await search.createIndex(index, schema)
  result.empty = await search.bulkIndex(index, [])
  result.bulk = await search.bulkIndex(index, docs)
  result.queries = []
  for (const query of queries) {
    const { processingTimeMs, ...response } = await search.search(index, query)
    assert.ok(Number.isFinite(processingTimeMs) && processingTimeMs >= 0)
    result.queries.push([query, response])
  }
  result.suggest = await search.suggest(index, 'lun', { fields: ['title'], limit: 1, fuzzy: true })
  result.suggestDefault = await search.suggest(index, 'lun')
  result.doc = await search.getDocument(index, 'one')
  await search.delete(index, 'one')
  result.after = await search.getDocument(index, 'one')
  await search.index(index, 'one', docs[0].document)

  const noSchemaDoc = { title: 'Schemaless item', flag: true, count: 42 }
  await search.index(noSchemaIndex, 'auto1', noSchemaDoc)
  result.noSchemaDoc = await search.getDocument(noSchemaIndex, 'auto1')
  const { processingTimeMs: _nsMs, ...noSchemaSearch } = await search.search(noSchemaIndex, {
    text: 'schemaless',
  })
  result.noSchemaSearch = noSchemaSearch

  const badDocs = meili
    ? [{ id: 'bad id!', document: { title: 'bad' } }]
    : [
        {
          id: 'bad1',
          document: {
            title: 'bad',
            group: 'blue',
            price: 'not-a-number',
            active: true,
            createdAt: 1700000000,
            location: [0, 0],
          },
        },
      ]
  result.badDocs = badDocs
  result.bulkFail = await search.bulkIndex(index, badDocs)

  try {
    result.missingIndexGet = { threw: false, value: await search.getDocument(missingIndex, 'one') }
  } catch {
    result.missingIndexGet = { threw: true }
  }

  try {
    await search.deleteIndex(missingIndex)
    result.deleteMissingIndex = { threw: false }
  } catch (e) {
    result.deleteMissingIndex = { threw: true, message: meili ? e.message : null }
  }

  try {
    await search.delete(missingIndex, 'one')
    result.deleteMissingIndexDoc = { threw: false }
  } catch (e) {
    result.deleteMissingIndexDoc = { threw: true, message: meili ? e.message : null }
  }

  try {
    await search.delete(index, 'nonexistent')
    result.deleteMissingDoc = { threw: false }
  } catch {
    result.deleteMissingDoc = { threw: true }
  }

  const invalidQueries = [
    { text: 'x', page: 0 },
    { text: 'x', page: 1.5 },
    { text: 'x', perPage: -1 },
    { text: 'x', perPage: 2.5 },
    { text: 'x', filters: { 'bad field': 'x' } },
    ...(meili ? [] : [{ text: 'x', filters: { group: 'bad`val' } }]),
  ]
  result.errors = []
  for (const query of invalidQueries) {
    await assert.rejects(search.search(index, query), (e) => {
      result.errors.push([query, e.message])
      return true
    })
  }
  console.log(JSON.stringify({ schema, docs, noSchemaDoc, result }))
} finally {
  await search.deleteIndex(index)
  await search.deleteIndex(noSchemaIndex)
}
