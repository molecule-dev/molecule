import { DatabaseSync } from 'node:sqlite'
import { setPool } from '@molecule/api-database'
import { createPool } from '@molecule/api-database-postgresql'
const [engine, path, name, mode] = process.argv.slice(2)
const sqlite = engine === 'sqlite'
function sqlitePool() {
  const db = new DatabaseSync(path)
  const pool = {
    async query(sql, args = []) {
      const stmt = db.prepare(sql)
      if (!stmt.columns().length) return { rows: [], rowCount: stmt.run(...args).changes }
      const rows = stmt.all(...args)
      return { rows, rowCount: rows.length }
    },
    async transaction() {
      db.exec('BEGIN')
      return {
        query: pool.query,
        async commit() {
          db.exec('COMMIT')
        },
        async rollback() {
          db.exec('ROLLBACK')
        },
      }
    },
    async end() {
      db.close()
    },
  }
  return pool
}
const pool = sqlite
  ? sqlitePool()
  : createPool({ connectionString: process.env.DATABASE_URL, ssl: false })
setPool(pool)
const { createProvider } = await import('@molecule/api-search-' + engine)
const api = createProvider(sqlite ? undefined : { tablePrefix: path })
const schema = {
  fields: { title: 'text', body: 'text', price: 'number', active: 'boolean' },
  searchableFields: ['title', 'tags', 'body'],
}
const docs = Array.from({ length: 36 }, (_, i) => ({
  id: 'doc-' + i,
  document: {
    title: [
      'Signal <&> Alpha',
      'Beta test',
      'Molecule Go',
      'Café ☕',
      'नमस्ते',
      '東京',
      'gamma & delta',
      'Åland land',
      'One two',
    ][i % 9],
    body: i % 2 ? 'Molecule beta <b>quick</b>' : 'test article alpha',
    tags: i % 3 ? ['red', 'blue'] : ['green'],
    active: i % 2 === 0,
    price: i % 7,
    hidden: 'secret',
    type: i % 2 ? 'book' : 'game',
    'with.dot': i % 4,
  },
}))
const rows = []
try {
  if (mode === 'read') {
    const first = await api.getDocument(name, 'java')
    const gone = await api.getDocument(name, 'doc-0')
    const result = await api.search(name, { text: 'replacement' })
    await api.deleteIndex(name)
    process.stdout.write(JSON.stringify({ first, gone, ids: result.hits.map((h) => h.id) }))
  } else {
    await api.createIndex(name, schema)
    const bulk = await api.bulkIndex(name, docs)
    const update = { ...docs[1].document, title: 'Updated title' }
    await api.index(name, 'doc-1', update)
    await api.delete(name, 'doc-10')
    for (let i = 0; i < 96; i++) {
      const text = [
        'Mol',
        'alpha',
        'bé',
        'beta',
        'red',
        '秘密',
        'test art',
        'café',
        '東京',
        '',
        'quick',
        'secret',
      ][i % 12]
      const query = {
        text,
        filters: [
          undefined,
          { price: 2 },
          { active: true },
          { type: 'game' },
          undefined,
          { 'with.dot': 2 },
          undefined,
        ][i % 7],
        facets: i % 3 ? ['active', 'type', 'price'] : undefined,
        sort: i % 4 === 0 ? [{ field: 'price', direction: i % 8 ? 'asc' : 'desc' }] : undefined,
        page: i % 5 === 1 ? 2 : 1,
        perPage: i % 7,
        highlight: i % 3 === 0,
      }
      const options = { fields: i % 2 ? ['title', 'body'] : undefined, limit: i % 5 }
      const result = await api.search(name, query)
      if (!(result.processingTimeMs >= 0)) throw new Error('Invalid processing time')
      delete result.processingTimeMs
      const suggestions = await api.suggest(name, text, options)
      rows.push({ query, result, options, suggestions })
    }
    const errors = []
    for (const q of [{ page: 0 }, { perPage: -1 }, { page: -2 }]) {
      try {
        await api.search(name, { text: 'a', ...q })
      } catch (e) {
        errors.push(e.message)
      }
    }
    process.stdout.write(
      JSON.stringify({
        schema,
        docs,
        bulk,
        update,
        updated: await api.getDocument(name, 'doc-1'),
        rows,
        errors,
      }),
    )
  }
} finally {
  await pool.end()
}
