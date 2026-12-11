import assert from 'node:assert/strict'
import { basename, join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [fixture, database, index, phase] = process.argv.slice(2)
assert.ok(basename(database).startsWith('rust-') && index.startsWith('rust-'))
const load = (name) => import(pathToFileURL(join(fixture, 'node_modules', name, 'dist/index.js')))
const { createPool } = await load('@molecule/api-database-sqlite')
const { setPool } = await load('@molecule/api-database')
const { createProvider } = await load('@molecule/api-search-sqlite')
const pool = createPool({ path: database })
setPool(pool)
const provider = createProvider()
const writeIndex = `${index}-write`
const nodeLifecycleIndex = `${index}-node-lifecycle`

async function stableResult(query, name = index) {
  const result = await provider.search(name, query)
  assert.ok(Number.isFinite(result.processingTimeMs) && result.processingTimeMs >= 0)
  delete result.processingTimeMs
  return result
}

try {
  if (phase === 'seed') {
    await provider.createIndex(index, { searchableFields: ['title'] })
    await provider.index(index, 'rust-node', {
      title: '<b>Rust apple</b>',
      popularity: 5,
      active: true,
      group: 5,
      optional: null,
    })
    for (const [suffix, schema] of [
      ['default-fields', { fields: { title: 'text' } }],
      ['empty-fields', { searchableFields: [] }],
    ]) {
      const name = `${index}-reference-${suffix}`
      await provider.createIndex(name, schema)
      await provider.index(name, 'rust-schema', { title: 'Rust schema' })
    }
    await provider.createIndex(writeIndex)
    const docs = `molecule_search_docs_${Buffer.from(writeIndex, 'utf16le').toString('hex')}`
    await pool.query(`CREATE TRIGGER rust_reject_search_reference BEFORE INSERT ON ${docs}
      WHEN NEW.id='rust-rejected' BEGIN SELECT RAISE(ABORT, 'rejected fixture'); END`)
  } else if (phase === 'lifecycle') {
    const native = JSON.parse(await text(process.stdin))
    assert.deepEqual(native, {
      indexed: await stableResult({ text: 'orchid' }),
      excluded: await stableResult({ text: 'fir' }),
      deleted: await provider.getDocument(index, 'rust-string-number'),
    })

    await provider.createIndex(nodeLifecycleIndex, { searchableFields: ['title'] })
    await provider.index(nodeLifecycleIndex, 'rust-node-old', { title: 'Willow' })
    await provider.createIndex(nodeLifecycleIndex, { searchableFields: ['summary'] })
    assert.equal((await provider.search(nodeLifecycleIndex, { text: 'willow' })).total, 1)
    await provider.delete(nodeLifecycleIndex, 'rust-node-old')
    await provider.delete(nodeLifecycleIndex, 'rust-node-old')
    assert.equal((await provider.search(nodeLifecycleIndex, { text: 'willow' })).total, 0)
    await provider.deleteIndex(nodeLifecycleIndex)
    await provider.deleteIndex(nodeLifecycleIndex)
    await provider.createIndex(nodeLifecycleIndex, { searchableFields: ['summary'] })
    await provider.index(nodeLifecycleIndex, 'rust-node-new', { title: 'Larch', summary: 'Aster' })
  } else {
    assert.equal(phase, 'compare')
    const native = JSON.parse(await text(process.stdin))
    const reference = {
      numeric: await stableResult({ text: '', filters: { popularity: 5 }, facets: ['active'] }),
      blank: await stableResult({ text: '\uFEFF' }),
      mixedFacets: await stableResult({ text: '', facets: ['group', 'optional', 'popularity'] }),
      prefix: await stableResult({ text: 'rust appl', highlight: true, facets: ['active'] }),
      suggestions: await provider.suggest(index, 'rust appl', { fields: ['title'] }),
      zeroSuggestions: await provider.suggest(index, 'rust appl', { limit: 0 }),
      noSuggestionFields: await provider.suggest(index, 'rust appl', { fields: [] }),
      searchableFields: [
        await stableResult({ text: 'rust sche' }, `${index}-reference-default-fields`),
        await stableResult({ text: 'rust sche' }, `${index}-reference-empty-fields`),
      ],
      widePage: await stableResult({ text: '', perPage: 2500 }),
      largeInput: await stableResult({ text: 'a'.repeat(5000) }),
      longIndex: await stableResult({ text: '' }, `rust-${'long'.repeat(40)}`),
      preferredFields: await provider.suggest(index, 'rust appl', {
        limit: 2500,
        fields: [...Array.from({ length: 40 }, (_, number) => `missing_${number}`), 'title'],
      }),
      bulk: await provider.bulkIndex(writeIndex, [
        { id: 'rust-accepted', document: { title: 'First' } },
        { id: 'rust-rejected', document: { title: 'Rejected' } },
        { id: '', document: { title: 'Empty legacy ID' } },
        { id: 'rust-accepted', document: { title: 'Last' } },
      ]),
      emptyId: await provider.getDocument(writeIndex, ''),
      accepted: await provider.getDocument(writeIndex, 'rust-accepted'),
      rejected: await provider.getDocument(writeIndex, 'rust-rejected'),
      fromRust: await provider.getDocument(index, 'rust-native'),
    }
    assert.deepEqual(native, JSON.parse(JSON.stringify(reference)))
    await provider.bulkDelete(index, ['rust-native', 'rust-node', 'rust-node', 'rust-absent'])
    assert.equal((await provider.search(index, { text: '' })).total, 1)
  }
} finally {
  await pool.end()
}
