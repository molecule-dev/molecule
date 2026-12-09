import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type DatabasePool, query, setPool, withTransaction } from '@molecule/api-database'
import { closeDefaultPool, createPool, pool as defaultPool } from '@molecule/api-database-sqlite'
import * as core from '@molecule/api-search'

import { createProvider, provider } from '../index.js'
import { tables } from '../storage.js'

let pool: DatabasePool
const indexName = 'articles'

beforeEach(async () => {
  pool = createPool({ path: ':memory:' })
  setPool(pool)
  core.setProvider(provider)
  await core.createIndex(indexName)
})
afterEach(() => pool.end())

describe('SQLite FTS5 search through the bonded pool', () => {
  it('creates independent indexes for names with punctuation, case, and shadow-table suffixes', async () => {
    const names = ['a-b', 'a_b', 'A-B', 'a-b_data', "quotes' and $1", 'articles']
    for (const name of names) {
      await core.createIndex(name)
      await core.index(name, 'same', { name })
    }
    await core.deleteIndex('a-b')
    await core.deleteIndex('a-b')
    await expect(core.search('a-b', { text: '' })).rejects.toThrow(/no such table/)
    for (const name of names.slice(1)) {
      expect(await core.getDocument(name, 'same')).toEqual({ name })
    }
    await core.createIndex('a-b')
    expect(await core.search('a-b', { text: '' })).toMatchObject({ total: 0 })
  })

  it('persists searchable field selection, includes string array elements, and preserves the full document', async () => {
    const field = "author's.$1"
    const doc = { [field]: ['Ada', 42, true, { other: 'inside' }], secret: 'private' }
    await provider.createIndex('people', { fields: { [field]: 'text' }, searchableFields: [field] })
    await createProvider().createIndex('people')
    await createProvider().index('people', '1', doc)
    expect(await core.getDocument('people', '1')).toEqual(doc)
    expect(await core.search('people', { text: 'ada' })).toMatchObject({ total: 1 })
    for (const text of ['private', '42', 'true', 'inside']) {
      expect(await core.search('people', { text })).toMatchObject({ total: 0 })
    }
    await provider.createIndex('metadata', { fields: {}, searchableFields: [] })
    await provider.index('metadata', 'only', { name: 'stored' })
    expect(await core.search('metadata', { text: 'stored' })).toMatchObject({ total: 0 })
    expect(await core.search('metadata', { text: '' })).toMatchObject({ total: 1 })
  })

  it('updates, retries, and deletes keep stored documents and tokens in sync', async () => {
    const id = "book ' one"
    await core.index(indexName, id, { title: 'old', obsolete: true })
    await core.index(indexName, id, { title: 'new' })
    expect(await core.getDocument(indexName, id)).toEqual({ title: 'new' })
    expect(await core.search(indexName, { text: 'old' })).toMatchObject({ total: 0 })
    expect(await core.search(indexName, { text: 'new' })).toMatchObject({ total: 1 })
    await core.deleteDocument(indexName, id)
    await core.deleteDocument(indexName, id)
    expect(await core.getDocument(indexName, id)).toBeNull()
    expect(await core.search(indexName, { text: 'new' })).toMatchObject({ total: 0 })
  })

  it('commits valid batch entries, reports invalid ones by ID, and applies repeated IDs in order', async () => {
    await core.index(indexName, '__proto__', { title: 'original' })
    const result = await core.bulkIndex(indexName, [
      { id: 'a', document: { title: 'first' } },
      { id: '__proto__', document: { invalid: 1n } },
      { id: 'b', document: { title: 'second' } },
      { id: 'a', document: { title: 'last' } },
    ])
    expect(result).toMatchObject({ indexed: 3, failed: 1 })
    expect(result.errors['__proto__']).toBe('SQLite rejected the document.')
    expect(await core.getDocument(indexName, '__proto__')).toEqual({ title: 'original' })
    expect(await core.search(indexName, { text: 'first' })).toMatchObject({ total: 0 })
    expect(await core.getDocument(indexName, 'a')).toEqual({ title: 'last' })
    await provider.bulkDelete(indexName, ['a', 'unknown', 'a', 'b'])
    expect(await core.search(indexName, { text: '' })).toMatchObject({ total: 1 })
    expect(await core.search(indexName, { text: 'last' })).toMatchObject({ total: 0 })
    expect(await core.bulkIndex(indexName, [])).toEqual({ indexed: 0, failed: 0, errors: {} })
    await provider.bulkDelete(indexName, [])
  })

  it('joins caller transactions so aborted updates and deletions restore searchable content', async () => {
    await core.index(indexName, '1', { title: 'before' })
    await expect(
      withTransaction(async () => {
        await core.index(indexName, '1', { title: 'during' })
        expect(await core.search(indexName, { text: 'during' })).toMatchObject({ total: 1 })
        await provider.bulkDelete(indexName, ['1'])
        throw new Error('cancel')
      }),
    ).rejects.toThrow('cancel')
    expect(await core.search(indexName, { text: 'before' })).toMatchObject({ total: 1 })
    expect(await core.search(indexName, { text: 'during' })).toMatchObject({ total: 0 })
  })

  it('serializes competing writes to the same external ID', async () => {
    await Promise.all(
      ['red', 'green', 'blue'].map((title) => core.index(indexName, 'same', { title })),
    )
    const doc = await core.getDocument(indexName, 'same')
    for (const text of ['red', 'green', 'blue']) {
      expect((await core.search(indexName, { text })).total).toBe(Number(text === doc?.title))
    }
    expect((await core.search(indexName, { text: '' })).total).toBe(1)
  })

  it('uses BM25 for relevance, then document ID for a stable tie break', async () => {
    await core.bulkIndex(indexName, [
      { id: 'b', document: { title: 'river water stone' } },
      { id: 'c', document: { title: 'water water water' } },
      { id: 'a', document: { title: 'river water stone' } },
    ])
    const { hits } = await core.search(indexName, { text: 'wat' })
    expect(hits.map((hit) => hit.id)).toEqual(['c', 'a', 'b'])
    expect(hits[0].score).toBeGreaterThan(hits[1].score)
    expect(hits[1].score).toBeGreaterThan(0)
  })

  it('treats punctuation, quotes, NUL, and operators as user text', async () => {
    await core.index(indexName, '1', { title: 'hello world OR NEAR café' })
    await core.index(indexName, '2', { title: 'hello' })
    for (const text of [
      '"hello-world"*',
      'hello:world',
      'hello OR world',
      'NEAR(hello)',
      'cafe',
      'hello\0world',
    ]) {
      expect(await core.search(indexName, { text })).toMatchObject({ hits: [{ id: '1' }] })
    }
    for (const text of ['"""', '(-*:)', 'NOT', 'absent OR hello']) {
      expect(await core.search(indexName, { text })).toMatchObject({ hits: [], total: 0 })
    }
  })

  it('returns an escaped snippet with only the matching prefix term emphasized', async () => {
    await core.index(indexName, '1', { title: '<b>intro</b> & testing' })
    const res = await core.search(indexName, { text: 'test', highlight: true })
    expect(res.hits[0].highlights).toEqual({
      _content: ['&lt;b&gt;intro&lt;/b&gt; &amp; <em>testing</em>'],
    })
    expect((await core.search(indexName, { text: 'test' })).hits[0].highlights).toBeUndefined()
    expect(
      (await core.search(indexName, { text: '  ', highlight: true })).hits[0].highlights,
    ).toBeUndefined()
  })

  it('applies filters, typed sorting and facets across pages in match and browse modes', async () => {
    const group = 'team."$1"'
    await core.bulkIndex(indexName, [
      { id: 'a', document: { title: 'post', [group]: 'red', price: 10, genre: 'tech' } },
      { id: 'b', document: { title: 'post', [group]: 'red', price: 2, genre: 'art' } },
      { id: 'c', document: { title: 'post', [group]: 'blue', price: 1, genre: 'other' } },
      { id: 'd', document: { title: 'misc', [group]: 'red', price: 20, genre: 'tech' } },
    ])
    for (const text of ['po', '\t ']) {
      const request = {
        text,
        perPage: 1,
        filters: { [group]: 'red' },
        facets: ['genre'],
        sort: [{ field: 'price', direction: 'asc' as const }],
      }
      const result = await core.search(indexName, request)
      const total = text === 'po' ? 2 : 3
      expect(result).toMatchObject({ total, page: 1, perPage: 1, hits: [{ id: 'b' }] })
      expect(result.facets?.genre).toContainEqual({ value: 'tech', count: total - 1 })
      expect(await core.search(indexName, { ...request, page: 2 })).toMatchObject({
        total,
        hits: [{ id: 'a' }],
      })
      expect(await core.search(indexName, { ...request, page: 8 })).toMatchObject({
        total,
        hits: [],
      })
      expect(await core.search(indexName, { ...request, perPage: 0 })).toMatchObject({
        total,
        hits: [],
      })
    }
  })

  it('distinguishes scalar JSON types, missing fields, and explicit null', async () => {
    const values = [true, 1, '1', null]
    for (const [i, value] of values.entries())
      await core.index(indexName, String(i), { value, scope: 'a' })
    await core.index(indexName, 'missing', { scope: 'a' })
    await core.index(indexName, 'elsewhere', { value: true, scope: 'b' })
    expect((await core.search(indexName, { text: '', facets: ['value'] })).facets?.value).toEqual([
      { value: '1', count: 2 },
      { value: 'true', count: 2 },
    ])
    for (const [i, value] of values.entries()) {
      expect(
        await core.search(indexName, { text: '', filters: { value, scope: 'a' } }),
      ).toMatchObject({ hits: [{ id: String(i) }] })
    }
  })

  it('suggests eligible labels in requested field order, before applying the limit', async () => {
    await core.bulkIndex(indexName, [
      { id: '1', document: { id: '1', title: 'sqlite sqlite' } },
      { id: '2', document: { id: '2', title: 'sqlite docs', label: 'Guide' } },
    ])
    expect(
      await core.suggest(indexName, 'sqli', { fields: ['missing', 'label'], limit: 1 }),
    ).toEqual([{ text: 'Guide', score: expect.any(Number) }])
    expect((await core.suggest(indexName, 'sqli', { limit: 1 }))[0].text).toBe('sqlite sqlite')
    for (const text of [' ', '""', 'none']) expect(await core.suggest(indexName, text)).toEqual([])
  })

  it('rolls back partially created indexes if an FTS table cannot be created', async () => {
    const { fts } = tables('scratch')
    await query('CREATE TABLE other (title TEXT)')
    await query(`CREATE INDEX ${fts} ON other(title)`)
    const objects = () => query<{ name: string }>('SELECT name FROM sqlite_schema ORDER BY name')
    const before = await objects()
    await expect(provider.createIndex('scratch')).rejects.toThrow(/already an index/)
    expect(await objects()).toEqual(before)
  })

  it('memoizes createIndex per active pool, invalidates on deleteIndex and closeDefaultPool, and never caches rolled-back DDL', async () => {
    // 1. Repeat createIndex on the same pool skips DDL transactions.
    const txSpy = vi.spyOn(pool, 'transaction')
    await core.createIndex(indexName)
    expect(txSpy).not.toHaveBeenCalled()
    txSpy.mockRestore()

    // 2. Rolled-back outer withTransaction does not poison the cache.
    await expect(
      withTransaction(async () => {
        await core.createIndex('rolled-back')
        throw new Error('abort')
      }),
    ).rejects.toThrow('abort')
    await core.createIndex('rolled-back')
    await core.index('rolled-back', '1', { title: 'survived' })
    expect(await core.search('rolled-back', { text: 'survived' })).toMatchObject({ total: 1 })

    // 3. Reopening the default SQLite pool proxy invalidates the WeakMap cache automatically.
    const prevPath = process.env.SQLITE_PATH
    try {
      process.env.SQLITE_PATH = ':memory:'
      setPool(defaultPool)
      await core.createIndex('tools')
      await core.index('tools', 't1', { name: 'Hammer' })
      expect(await core.search('tools', { text: 'ham' })).toMatchObject({ total: 1 })

      await closeDefaultPool()

      await core.createIndex('tools')
      expect(await core.search('tools', { text: 'ham' })).toMatchObject({ total: 0 })
      await core.index('tools', 't2', { name: 'Wrench' })
      expect(await core.search('tools', { text: 'wre' })).toMatchObject({ total: 1 })
    } finally {
      await closeDefaultPool()
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
      setPool(pool)
    }
  })
})
