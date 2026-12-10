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

async function stableResult(query) {
  const result = await provider.search(index, query)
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
    })
  } else {
    assert.equal(phase, 'compare')
    const native = JSON.parse(await text(process.stdin))
    const reference = {
      numeric: await stableResult({ text: '', filters: { popularity: 5 }, facets: ['active'] }),
      blank: await stableResult({ text: '\uFEFF' }),
      prefix: await stableResult({ text: 'rust appl', highlight: true, facets: ['active'] }),
      suggestions: await provider.suggest(index, 'rust appl', { fields: ['title'] }),
      fromRust: await provider.getDocument(index, 'rust-native'),
    }
    assert.deepEqual(native, JSON.parse(JSON.stringify(reference)))
    await provider.bulkDelete(index, ['rust-native', 'rust-node', 'rust-node', 'rust-absent'])
    assert.equal((await provider.search(index, { text: '' })).total, 1)
  }
} finally {
  await pool.end()
}
