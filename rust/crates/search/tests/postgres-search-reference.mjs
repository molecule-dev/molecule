import assert from 'node:assert/strict'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const [fixture, prefix, phase] = process.argv.slice(2)
let address
try {
  address = new URL(process.env.DATABASE_URL)
} catch {
  throw new Error('Configure the disposable local PostgreSQL database.')
}
assert.ok(['postgres:', 'postgresql:'].includes(address.protocol))
assert.ok(['127.0.0.1', '[::1]', 'localhost'].includes(address.hostname))
assert.match(address.pathname, /^\/rust-[^/]+$/)
assert.match(prefix, /^rust_search_[a-f0-9]{12}_$/)
const overrides = new Set([
  'host',
  'hostaddr',
  'port',
  'database',
  'dbname',
  'service',
  'servicefile',
])
assert.ok(![...address.searchParams.keys()].some((key) => overrides.has(key.toLowerCase())))

const load = (name) => import(pathToFileURL(join(fixture, 'node_modules', name, 'dist/index.js')))
const { setPool } = await load('@molecule/api-database')
const { pool, closeDefaultPool } = await load('@molecule/api-database-postgresql')
const { createProvider } = await load('@molecule/api-search-postgres')
setPool(pool)
const provider = createProvider({ tablePrefix: prefix })
const index = 'rust-cross-runtime'

async function stableResult(query) {
  const result = await provider.search(index, { text: '', ...query })
  assert.ok(Number.isFinite(result.processingTimeMs) && result.processingTimeMs >= 0)
  delete result.processingTimeMs
  return result
}

try {
  if (phase === 'seed') {
    await provider.createIndex(index, {
      fields: { rank: 'number', observedAt: 'date', active: 'boolean' },
    })
    await provider.index(index, 'rust-published', {
      title: "Published search's edge-case",
      rank: '10',
      observedAt: '2025-01-01T01:00:00+04:00',
      visible: 5,
      active: 'false',
      nullable: null,
    })
  } else {
    assert.equal(phase, 'compare')
    const native = JSON.parse(await text(process.stdin))
    try {
      const reference = {
        ranks: await stableResult({
          filters: { visible: 5 },
          sort: [{ field: 'rank', direction: 'asc' }],
          facets: ['visible', 'nullable'],
        }),
        dates: await stableResult({ sort: [{ field: 'observedAt', direction: 'asc' }] }),
        active: await stableResult({
          filters: { active: false },
          sort: [{ field: 'active', direction: 'asc' }],
        }),
        nullFilter: await stableResult({ filters: { nullable: null } }),
        highlight: await stableResult({ text: "search's\uFEFFedge-case", highlight: true }),
        punctuation: await stableResult({ text: '( & )' }),
        fromRust: await provider.getDocument(index, 'rust-native'),
      }
      assert.deepEqual(native, JSON.parse(JSON.stringify(reference)))
    } finally {
      await provider.deleteIndex(index)
    }
  }
} catch (error) {
  console.error(
    error?.code === 'ERR_ASSERTION' ? error.message : 'Published PostgreSQL search fixture failed.',
  )
  process.exitCode = 1
} finally {
  await closeDefaultPool()
}
