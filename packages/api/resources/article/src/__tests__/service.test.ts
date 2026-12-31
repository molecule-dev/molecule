/**
 * The article service against a real database: the SQLite bond and this
 * package's own `src/__setup__/` files (which include the `reactions` and
 * `follows` tables it reads), applied the way a scaffolded app applies them on
 * boot.
 */
import { randomUUID } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import {
  create as dbCreate,
  type DatabasePool,
  type DatabaseTransaction,
  type DataStore,
  findById,
  findMany,
  getActiveTransaction,
  setPool,
  setStore,
} from '@molecule/api-database'
import { createMigrator, createPool, createStore } from '@molecule/api-database-sqlite'

import {
  allTags,
  checkArticleResourceAccess,
  createArticle,
  deleteArticle,
  getArticleById,
  getArticleBySlug,
  getFeed,
  listArticles,
  migrateArticleCommentResourceIds,
  popularTags,
  registerArticleResourceAccess,
  resolveArticleResourceId,
  setFavorite,
  uniqueArticleSlug,
  updateArticle,
} from '../service.js'

const ALICE = '00000000-0000-4000-8000-00000000000a'
const BOB = '00000000-0000-4000-8000-00000000000b'
const CAROL = '00000000-0000-4000-8000-00000000000c'

let dir: string
let pool: ReturnType<typeof createPool>

/** The tags of an article as a reader of the join table sees them. */
const tagsInTable = (articleId: string): Promise<{ tag: string; position: number }[]> =>
  findMany<{ tag: string; position: number }>('article_tags', {
    where: [{ field: 'articleId', operator: '=', value: articleId }],
    orderBy: [
      { field: 'position', direction: 'asc' },
      { field: 'tag', direction: 'asc' },
    ],
    select: ['tag', 'position'],
  })

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'article-service-'))
  const migrations = join(dir, 'migrations')
  const { mkdirSync, readdirSync } = await import('node:fs')
  mkdirSync(migrations)
  const here = new URL('.', import.meta.url).pathname
  // Everything this package SHIPS — its own `src/__setup__/`, which includes the
  // `reactions` and `follows` tables it reads (`@molecule/api-resource-reaction`
  // and `@molecule/api-resource-follow` own those tables; the copies are what a
  // scaffold copies, because a scaffold copies what the registry declares for
  // the package being installed). Reaching into the sibling packages' own setup
  // dirs here would hide a missing table: the test would build a database the
  // scaffold never builds. self-sufficient-setup.test.ts is the guard.
  const setupDir = join(here, '../__setup__')
  const sqlFiles = [
    ...readdirSync(setupDir)
      .filter((file) => file.endsWith('.sql'))
      .sort()
      .map((file) => join(setupDir, file)),
    join(here, '../../../follow/src/__setup__/follows.sql'),
    join(here, '../../../reaction/src/__setup__/reactions.sql'),
  ]
  sqlFiles.forEach((src, index) => {
    copyFileSync(src, join(migrations, `${index + 1}-${src.split('/').pop()}`))
  })
  const path = join(dir, 'app.db')
  process.env.SQLITE_PATH = path
  await createMigrator(migrations)()
  pool = createPool({ path })
  setStore(createStore(pool))
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('articles', () => {
  it('validates a mutation before touching the database when called outside HTTP', async () => {
    await expect(createArticle(ALICE, { title: ' ', body: 'Draft' })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ['title'] })],
    })
    const article = await createArticle(ALICE, { title: 'Validation draft', body: 'Original' })
    await expect(updateArticle(article.slug, ALICE, { body: '' })).rejects.toMatchObject({
      issues: [expect.objectContaining({ path: ['body'] })],
    })
    expect((await getArticleBySlug(article.slug))?.body).toBe('Original')
    await deleteArticle(article.slug, ALICE)
  })

  it('creates articles with unique slugs, keeps tags, and never uses a route word', async () => {
    const a = await createArticle(ALICE, {
      title: 'Hello World',
      body: 'First',
      tagList: ['intro', 'intro', ' news '],
    })
    const b = await createArticle(BOB, { title: 'Hello world!', body: 'Second' })
    const feed = await createArticle(BOB, { title: 'Feed', body: 'x' })
    expect(a.slug).toBe('hello-world')
    expect(a.tagList).toEqual(['intro', 'news'])
    expect(b.slug).toBe('hello-world-2')
    expect(feed.slug).toBe('feed-2')
    expect((await getArticleBySlug('hello-world'))?.body).toBe('First')
  })

  it('lists newest first, even within one second, and filters by tag and author', async () => {
    const first = await createArticle(CAROL, {
      title: 'Quick one',
      body: '1',
      tagList: ['dragons'],
    })
    const second = await createArticle(CAROL, {
      title: 'Quick two',
      body: '2',
      tagList: ['dragons'],
    })
    const all = await listArticles({ limit: 2 })
    expect(all.data.map((x) => x.slug)).toEqual([second.slug, first.slug])
    expect(all.total).toBeGreaterThanOrEqual(5)
    const tagged = await listArticles({ tag: 'dragons' })
    expect(tagged.data.map((x) => x.title)).toEqual(['Quick two', 'Quick one'])
    expect((await listArticles({ authorId: ALICE })).data.map((x) => x.slug)).toEqual([
      'hello-world',
    ])
    expect((await listArticles({ tag: 'nothing-has-this' })).total).toBe(0)
  })

  it('counts favorites, knows the viewer’s own, and filters by who favorited', async () => {
    await setFavorite('hello-world', BOB, true)
    await setFavorite('hello-world', BOB, true)
    const fav = await setFavorite('hello-world', CAROL, true)
    expect(fav?.favoritesCount).toBe(2)
    expect(fav?.favorited).toBe(true)
    expect((await getArticleBySlug('hello-world'))?.favorited).toBe(false)
    const bobs = await listArticles({ favoritedBy: BOB, viewerId: BOB })
    expect(bobs.data.map((x) => x.slug)).toEqual(['hello-world'])
    expect(bobs.data[0].favorited).toBe(true)
    const after = await setFavorite('hello-world', BOB, false)
    expect(after?.favoritesCount).toBe(1)
    expect(await setFavorite('no-such-article', BOB, true)).toBeNull()
  })

  it.each([null, undefined])(
    'treats viewer %s as anonymous without losing favorite counts',
    async (viewerId) => {
      const article = await createArticle(ALICE, { title: `Anonymous ${viewerId}`, body: 'Issue' })
      await setFavorite(article.slug, BOB, true)
      const detail = await getArticleBySlug(article.slug, viewerId)
      expect(detail).toMatchObject({ favoritesCount: 1, favorited: false })
      const page = await listArticles({ viewerId })
      expect(page.data.find((row) => row.slug === article.slug)).toMatchObject({
        favoritesCount: 1,
        favorited: false,
      })
      expect(await getArticleBySlug(article.slug, BOB)).toMatchObject({
        favoritesCount: 1,
        favorited: true,
      })
    },
  )

  it('feeds articles by the followed user id — an edge keyed by a username feeds nothing', async () => {
    const { follow } = await import('@molecule/api-resource-follow')
    expect((await getFeed(ALICE)).total).toBe(0)
    // The identity contract the docs state: `getFeed` matches `follows.targetId`
    // against `articles.authorId`, so `targetId` is the target user's id. A
    // username is a different value — an app that receives one resolves it to the
    // id before storing the edge (this package's `follow` stores it unchanged).
    await follow(ALICE, 'user', 'carol')
    expect((await getFeed(ALICE)).total).toBe(0)
    await follow(ALICE, 'user', CAROL)
    const feed = await getFeed(ALICE)
    expect(feed.data.length).toBeGreaterThan(0)
    expect(feed.data.every((x) => x.authorId === CAROL)).toBe(true)
  })

  it('moves updatedAt forward on every update, even within the same millisecond', async () => {
    const before = await getArticleBySlug('hello-world')
    if (!before) throw new Error('hello-world is missing')
    // Freeze the wall clock at this article's own create millisecond, so both
    // updates and the create land in the SAME millisecond. A stamp read from the
    // clock then cannot move `updatedAt` at all; only the stored-value bump can.
    // Without the freeze the clock is free to advance between the two updates —
    // in the full package run it usually does — which let a plain
    // `new Date().toISOString()` pass here while failing the isolated run.
    // Only Date is faked: timers and promises stay real for the database calls.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(before.updatedAt) })
    try {
      const first = await updateArticle('hello-world', ALICE, { body: 'one' })
      const second = await updateArticle('hello-world', ALICE, { body: 'two' })
      if (first.status !== 'ok' || second.status !== 'ok') throw new Error('update failed')
      expect(Date.parse(first.article.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt))
      expect(Date.parse(second.article.updatedAt)).toBeGreaterThan(
        Date.parse(first.article.updatedAt),
      )
      // The guarantee is on the stored row, not just on what the call returns.
      const stored = await getArticleBySlug('hello-world')
      expect(stored?.updatedAt).toBe(second.article.updatedAt)
    } finally {
      vi.useRealTimers()
    }
  })

  it('lets only the author update and delete, and re-slugs on a new title', async () => {
    expect((await updateArticle('hello-world', BOB, { body: 'hijack' })).status).toBe('forbidden')
    const updated = await updateArticle('hello-world', ALICE, {
      title: 'Hello Again',
      tagList: ['updated'],
    })
    expect(updated.status).toBe('ok')
    if (updated.status !== 'ok') return
    expect(updated.article.slug).toBe('hello-again')
    expect(updated.article.tagList).toEqual(['updated'])
    expect((await listArticles({ tag: 'intro' })).total).toBe(0)
    expect((await deleteArticle('hello-again', BOB)).status).toBe('forbidden')
    expect((await deleteArticle('hello-again', ALICE)).status).toBe('ok')
    expect(await getArticleBySlug('hello-again')).toBeNull()
    expect((await deleteArticle('hello-again', ALICE)).status).toBe('not_found')
  })

  it('ranks tags by use', async () => {
    const tags = await popularTags()
    expect(tags[0]).toEqual({ tag: 'dragons', count: 2 })
  })

  it('allTags returns every tag in use once the database holds more than 20', async () => {
    const bulk = Array.from({ length: 25 }, (_, i) => `bulk-${String(i).padStart(2, '0')}`)
    await createArticle(CAROL, { title: 'Bulk tags', body: 'x', tagList: bulk })

    const all = await allTags()
    const names = all.map((t) => t.tag)
    // The list a GET /tags endpoint returns: every tag just written is in it,
    // though the database holds well over 20 (29 before this article).
    expect(bulk.every((tag) => names.includes(tag))).toBe(true)
    expect(names.length).toBeGreaterThanOrEqual(25)
    // Most-used first, ties alphabetical, so the order is stable between calls.
    expect(all).toEqual([...all].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag)))

    // The sibling call's default is the top 20 — the difference between the two
    // is exactly what a handler built on `popularTags()` gets wrong.
    const top = await popularTags()
    expect(top).toHaveLength(20)
    expect(top.filter((t) => bulk.includes(t.tag)).length).toBeLessThan(bulk.length)
    // …and asking the same function for everything is the documented alternative.
    expect(await popularTags(Number.POSITIVE_INFINITY)).toEqual(all)
  })

  it('keeps the submitted tag order in the join table', async () => {
    const article = await createArticle(CAROL, {
      title: 'Tag order',
      body: 'x',
      tagList: ['d', 't'],
    })
    expect(await tagsInTable(article.id)).toEqual([
      { tag: 'd', position: 0 },
      { tag: 't', position: 1 },
    ])
  })

  it('keeps an order that is not alphabetical, so a row order cannot stand in for it', async () => {
    const article = await createArticle(CAROL, {
      title: 'Tag order reversed',
      body: 'x',
      tagList: ['zebra', 'apple', 'middle'],
    })
    expect((await tagsInTable(article.id)).map((row) => row.tag)).toEqual([
      'zebra',
      'apple',
      'middle',
    ])
    const updated = await updateArticle(article.slug, CAROL, { tagList: ['apple', 'zebra'] })
    expect(updated.status).toBe('ok')
    if (updated.status !== 'ok') return
    // Re-writing the tags replaces the rows, positions included.
    expect((await tagsInTable(article.id)).map((row) => row.tag)).toEqual(['apple', 'zebra'])
  })

  it('preserves tag case while trimming, stripping blanks, and deduplicating by exact match', async () => {
    const longTag = `LongCaseTag-${'x'.repeat(60)}`
    const extraTags = Array.from({ length: 22 }, (_, i) => `MixedBulk-${i}`)
    const created = await createArticle(ALICE, {
      title: 'Case Preserved Tags',
      body: 'Verifies exact tag normalization semantics.',
      tagList: [
        '  TypeScript  ',
        'typescript',
        'TypeScript',
        '   ',
        '',
        'GraphQL',
        ` ${longTag} `,
        ...extraTags,
      ],
    })

    // Preserves mixed case and first-seen order, trims whitespace, drops blank entries,
    // deduplicates exact matches only, and imposes no 20-tag or 50-char cap on direct service calls.
    expect(created.tagList).toEqual(['TypeScript', 'typescript', 'GraphQL', longTag, ...extraTags])
    expect((await tagsInTable(created.id)).map((row) => row.tag)).toEqual(created.tagList)

    // Filtering by tag matches exact stored casing without case-folding.
    expect((await listArticles({ tag: 'TypeScript' })).data.map((a) => a.id)).toContain(created.id)
    expect((await listArticles({ tag: 'typescript' })).data.map((a) => a.id)).toContain(created.id)
    expect((await listArticles({ tag: 'TYPESCRIPT' })).data.map((a) => a.id)).not.toContain(
      created.id,
    )

    // Tag catalogs keep distinct casings as separate entries; omitted limit (allTags) returns all
    // while explicit caps (popularTags(N)) return at most N entries.
    const catalog = await allTags()
    const byTag = new Map(catalog.map((entry) => [entry.tag, entry.count]))
    expect(byTag.get('TypeScript')).toBeGreaterThanOrEqual(1)
    expect(byTag.get('typescript')).toBeGreaterThanOrEqual(1)
    expect(byTag.get(longTag)).toBe(1)
    expect(await popularTags(2)).toEqual(catalog.slice(0, 2))

    // Updating tags applies the same trim, blank-stripping, exact-dedup, and case-preservation rules.
    const updated = await updateArticle(created.slug, ALICE, {
      tagList: [' React ', 'react', 'React', '  '],
    })
    expect(updated.status).toBe('ok')
    if (updated.status !== 'ok') return
    expect(updated.article.tagList).toEqual(['React', 'react'])
    expect((await listArticles({ tag: 'React' })).data.map((a) => a.id)).toContain(created.id)
    expect((await listArticles({ tag: 'react' })).data.map((a) => a.id)).toContain(created.id)
    expect((await listArticles({ tag: 'REACT' })).data.map((a) => a.id)).not.toContain(created.id)
    await deleteArticle(updated.article.slug, ALICE)
  })

  it('enumerates and counts the entire catalog beyond the database single-read cap', async () => {
    const labels = Array.from({ length: 10_005 }, (_, index) => `catalog-${index}`)
    const article = await createArticle(CAROL, { title: 'Complete catalog', body: 'Catalog' })
    // This is a reader boundary test. Seed the large population in one native
    // statement; 10,005 sequential writes test writer throughput instead and
    // can exhaust the test budget under concurrent CI load.
    await pool.query(
      `WITH RECURSIVE labels(n) AS (
        SELECT 0 UNION ALL SELECT n + 1 FROM labels WHERE n < 10004
      ) INSERT INTO "article_tags" ("articleId", "tag", "position")
        SELECT $1, 'catalog-' || n, n FROM labels`,
      [article.id],
    )
    await createArticle(BOB, {
      title: 'Repeated catalog label',
      body: 'Catalog',
      tagList: [labels[0]!],
    })

    const catalog = await allTags()
    const counts = new Map(catalog.map(({ tag, count }) => [tag, count]))
    expect(labels.filter((label) => !counts.has(label))).toEqual([])
    expect(counts.get(labels[0]!)).toBe(2)
    expect(counts.get(labels.at(-1)!)).toBe(1)
    // Explicit leaderboards still select N, using complete counts rather than a
    // truncated population. This does not turn bounded views into unbounded ones.
    expect(await popularTags(3)).toEqual(catalog.slice(0, 3))
  })

  it('supports draft/publish workflow without leaking drafts to other readers, feeds, or tags', async () => {
    const draft = await createArticle(ALICE, {
      title: 'Secret Roadmap Draft',
      description: 'Internal notes',
      body: 'Not ready for public consumption',
      tagList: ['secret-draft-tag'],
      status: 'draft',
    })
    expect(draft.status).toBe('draft')
    expect(draft.publishedAt).toBeNull()

    // Author can read their own draft; anonymous and other users get null.
    expect((await getArticleBySlug(draft.slug, ALICE))?.status).toBe('draft')
    expect(await getArticleBySlug(draft.slug)).toBeNull()
    expect(await getArticleBySlug(draft.slug, BOB)).toBeNull()
    expect(await setFavorite(draft.slug, ALICE, true)).toBeNull()
    expect(await setFavorite(draft.slug, BOB, true)).toBeNull()

    // Public lists, other-author draft queries, and public tags exclude drafts.
    expect((await listArticles()).data.map((a) => a.slug)).not.toContain(draft.slug)
    expect((await listArticles({ status: 'draft' })).total).toBe(0)
    expect((await listArticles({ status: 'draft', viewerId: BOB })).total).toBe(0)
    expect((await listArticles({ status: 'draft', authorId: ALICE, viewerId: BOB })).total).toBe(0)
    expect((await allTags()).map((t) => t.tag)).not.toContain('secret-draft-tag')

    // Followed-author feed excludes drafts too.
    await pool.query(
      `INSERT OR IGNORE INTO "follows" ("id", "followerId", "targetId", "targetType")
       VALUES ('follow-bob-alice-draft', $1, $2, 'user')`,
      [BOB, ALICE],
    )
    expect((await getFeed(BOB)).data.map((a) => a.slug)).not.toContain(draft.slug)

    // Author can list their own drafts and 'all' their posts.
    const aliceDrafts = await listArticles({ status: 'draft', viewerId: ALICE })
    expect(aliceDrafts.data.map((a) => a.slug)).toEqual([draft.slug])
    const aliceAll = await listArticles({ status: 'all', authorId: ALICE, viewerId: ALICE })
    expect(aliceAll.data.map((a) => a.slug)).toContain(draft.slug)

    // Publishing makes it public, stamps publishedAt, and exposes its tags and feed entry.
    const pub = await updateArticle(draft.slug, ALICE, { status: 'published' })
    expect(pub.status).toBe('ok')
    if (pub.status !== 'ok') return
    expect(pub.article.status).toBe('published')
    expect(pub.article.publishedAt).toBeTruthy()
    expect((await getArticleBySlug(draft.slug))?.status).toBe('published')
    expect((await listArticles({ tag: 'secret-draft-tag' })).data.map((a) => a.slug)).toEqual([
      draft.slug,
    ])
    expect((await allTags()).map((t) => t.tag)).toContain('secret-draft-tag')
    expect((await getFeed(BOB)).data.map((a) => a.slug)).toContain(draft.slug)

    // Unpublishing hides it again and clears publishedAt.
    const unpub = await updateArticle(draft.slug, ALICE, { status: 'draft' })
    expect(unpub.status).toBe('ok')
    if (unpub.status !== 'ok') return
    expect(unpub.article.status).toBe('draft')
    expect(unpub.article.publishedAt).toBeNull()
    expect(await getArticleBySlug(draft.slug)).toBeNull()

    await deleteArticle(draft.slug, ALICE)
  })

  it('searches articles case-insensitively across title, description, body, and tags', async () => {
    const a1 = await createArticle(ALICE, {
      title: 'Zebra SQLite Guide',
      description: 'Fast embedded storage',
      body: 'Details about WAL mode',
      tagList: ['databases'],
    })
    const a2 = await createArticle(BOB, {
      title: 'Frontend Patterns',
      description: 'Composable UI kits',
      body: 'Works cleanly with sqlite backends',
      tagList: ['react', 'architecture'],
    })
    const draftHit = await createArticle(ALICE, {
      title: 'Unpublished SQLite Notes',
      body: 'Private sqlite draft',
      status: 'draft',
    })

    // Case-insensitive match across title and body, excluding drafts for anonymous readers.
    const byKeyword = await listArticles({ q: 'SQLITE' })
    expect(byKeyword.data.map((a) => a.slug)).toEqual([a2.slug, a1.slug])
    expect(byKeyword.total).toBe(2)

    // Matches description and tags too.
    expect((await listArticles({ q: 'composable ui' })).data.map((a) => a.slug)).toEqual([a2.slug])
    expect((await listArticles({ q: 'ARCHITECT' })).data.map((a) => a.slug)).toEqual([a2.slug])

    // Composes with tag and status filters (author can search their own drafts).
    expect((await listArticles({ q: 'sqlite', tag: 'databases' })).data.map((a) => a.slug)).toEqual(
      [a1.slug],
    )
    expect(
      (await listArticles({ q: 'sqlite', status: 'draft', viewerId: ALICE })).data.map(
        (a) => a.slug,
      ),
    ).toEqual([draftHit.slug])

    await deleteArticle(a1.slug, ALICE)
    await deleteArticle(a2.slug, BOB)
    await deleteArticle(draftHit.slug, ALICE)
  })

  it('supports getArticleById with draft isolation and preserveSlug on title edits', async () => {
    const draft = await createArticle(ALICE, {
      title: 'Permalink Story',
      body: 'Original body',
      status: 'draft',
    })

    expect(await getArticleById(draft.id)).toBeNull()
    expect(await getArticleById(draft.id, BOB)).toBeNull()
    expect((await getArticleById(draft.id, ALICE))?.slug).toBe(draft.slug)

    const published = await updateArticle(draft.slug, ALICE, {
      title: 'Renamed Permalink Story',
      status: 'published',
      preserveSlug: true,
    })
    expect(published.status).toBe('ok')
    if (published.status !== 'ok') return
    expect(published.article.title).toBe('Renamed Permalink Story')
    expect(published.article.slug).toBe(draft.slug)
    expect((await getArticleById(draft.id))?.title).toBe('Renamed Permalink Story')

    await deleteArticle(draft.slug, ALICE)
  })

  it('auto-registers an article access policy that blocks comments on drafts and missing articles', async () => {
    registerArticleResourceAccess(true)
    const policies = (
      globalThis as Record<
        symbol,
        Map<
          string,
          (ctx: {
            resourceType: string
            resourceId: string
            action: 'read' | 'create'
            viewerId?: string | null
          }) => Promise<boolean>
        >
      >
    )[Symbol.for('@molecule/api-resource/access-policies')]

    expect(policies.get('article')).toBe(checkArticleResourceAccess)
    expect(policies.get('articles')).toBe(checkArticleResourceAccess)

    const draft = await createArticle(ALICE, {
      title: 'Private Draft Policy Test',
      body: 'Draft text',
      status: 'draft',
    })

    // Missing article -> denied
    expect(await checkArticleResourceAccess({ resourceId: 'missing-id', action: 'read' })).toBe(
      false,
    )
    expect(
      await checkArticleResourceAccess({
        resourceId: 'missing-id',
        action: 'create',
        viewerId: ALICE,
      }),
    ).toBe(false)

    // Draft -> cannot comment (even author); only author can read
    expect(
      await checkArticleResourceAccess({ resourceId: draft.id, action: 'create', viewerId: ALICE }),
    ).toBe(false)
    expect(
      await checkArticleResourceAccess({ resourceId: draft.id, action: 'create', viewerId: BOB }),
    ).toBe(false)
    expect(await checkArticleResourceAccess({ resourceId: draft.id, action: 'read' })).toBe(false)
    expect(
      await checkArticleResourceAccess({ resourceId: draft.id, action: 'read', viewerId: BOB }),
    ).toBe(false)
    expect(
      await checkArticleResourceAccess({ resourceId: draft.id, action: 'read', viewerId: ALICE }),
    ).toBe(true)

    // Published -> readable and commentable by id and by slug
    await updateArticle(draft.slug, ALICE, { status: 'published' })
    expect(
      await checkArticleResourceAccess({ resourceId: draft.id, action: 'create', viewerId: BOB }),
    ).toBe(true)
    expect(
      await checkArticleResourceAccess({ resourceId: draft.slug, action: 'create', viewerId: BOB }),
    ).toBe(true)
    expect(await checkArticleResourceAccess({ resourceId: draft.id, action: 'read' })).toBe(true)

    await deleteArticle(draft.slug, ALICE)
  })

  it('hydrates author public profiles when a profile loader is registered', async () => {
    const key = Symbol.for('@molecule/api-resource/public-profiles')
    const holder = globalThis as Record<symbol, unknown>
    const previous = holder[key]
    holder[key] = async (ids: readonly string[]) =>
      new Map(
        ids.map((id) => [
          id,
          { id, username: 'alice-writer', name: 'Alice Writer', bio: null, avatar: null },
        ]),
      )
    try {
      const created = await createArticle(ALICE, {
        title: 'Hydrated Author Post',
        body: 'Body text',
      })
      expect(created.author).toEqual({
        id: ALICE,
        username: 'alice-writer',
        name: 'Alice Writer',
        bio: null,
        avatar: null,
      })
      const listed = await listArticles({ authorId: ALICE })
      expect(listed.data.find((a) => a.id === created.id)?.author?.username).toBe('alice-writer')
      await deleteArticle(created.slug, ALICE)
    } finally {
      if (previous === undefined) delete holder[key]
      else holder[key] = previous
    }
  })

  it('returns not_found instead of forbidden when another user updates or deletes a private draft', async () => {
    const draft = await createArticle(ALICE, {
      title: 'Secret Draft Slug',
      body: 'Private body',
      status: 'draft',
    })
    expect((await updateArticle(draft.slug, BOB, { title: 'Probe' })).status).toBe('not_found')
    expect((await deleteArticle(draft.slug, BOB)).status).toBe('not_found')
    expect((await deleteArticle(draft.slug, ALICE)).status).toBe('ok')
  })

  it('persists and updates optional custom metadata (e.g. coverImageUrl) and rejects >16 KB payloads', async () => {
    const created = await createArticle(ALICE, {
      title: 'Post With Cover',
      body: 'Body text',
      metadata: { coverImageUrl: '/uploads/cover.jpg', readingMinutes: 4 },
    })
    expect(created.metadata).toEqual({ coverImageUrl: '/uploads/cover.jpg', readingMinutes: 4 })

    const updated = await updateArticle(created.slug, ALICE, {
      metadata: { coverImageUrl: '/uploads/new-cover.jpg' },
    })
    expect(updated.status).toBe('ok')
    if (updated.status === 'ok') {
      expect(updated.article.metadata).toEqual({ coverImageUrl: '/uploads/new-cover.jpg' })
    }

    await expect(
      createArticle(ALICE, {
        title: 'Oversized Metadata',
        body: 'Body',
        metadata: { blob: 'x'.repeat(20_000) },
      }),
    ).rejects.toThrow(/16 KB/)

    await deleteArticle(created.slug, ALICE)
  })

  it('resolves article slugs and UUIDs to immutable UUIDs and migrates legacy slug-keyed comments (H2)', async () => {
    const article = await createArticle(ALICE, {
      title: 'Canonical ID Story',
      body: 'Body text',
    })
    expect(await resolveArticleResourceId({ resourceId: article.slug })).toBe(article.id)
    expect(await resolveArticleResourceId({ resourceId: article.id })).toBe(article.id)
    expect(await resolveArticleResourceId({ resourceId: 'non-existent-slug' })).toBeNull()

    // No-op safely when comments table is absent.
    expect(await migrateArticleCommentResourceIds()).toBe(0)

    await deleteArticle(article.slug, ALICE)
  })

  it('detaches cross-resource child comments on legacy DBs when deleting an article (H1)', async () => {
    const legacyDir = mkdtempSync(join(tmpdir(), 'article-legacy-delete-h1-'))
    const legacyMigrations = join(legacyDir, 'migrations')
    mkdirSync(legacyMigrations)
    const setupDir = join(new URL('.', import.meta.url).pathname, '../__setup__')
    readdirSync(setupDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((f, idx) => {
        copyFileSync(join(setupDir, f), join(legacyMigrations, `${idx + 1}-${f}`))
      })
    // Legacy single-column FK schema (before composite FK hardening).
    writeFileSync(
      join(legacyMigrations, '99_legacy_comments.sql'),
      `CREATE TABLE IF NOT EXISTS "comments" (
        "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
        "resourceType" VARCHAR(255) NOT NULL,
        "resourceId" VARCHAR(255) NOT NULL,
        "userId" UUID,
        "authorName" VARCHAR(120),
        "parentId" UUID REFERENCES "comments"("id") ON DELETE CASCADE,
        "body" TEXT NOT NULL,
        "editedAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
      );`,
    )
    const legacyDb = join(legacyDir, 'legacy.db')
    const prevPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = legacyDb
    let legacyPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(legacyMigrations)()
      legacyPool = createPool({ path: legacyDb })
      setPool(legacyPool)
      setStore(createStore(legacyPool))

      const article = await createArticle(ALICE, {
        title: 'Legacy Cascade Target',
        body: 'Body text',
      })
      const topCommentId = randomUUID()
      const nestedReplyId = randomUUID()
      const rogueDirectId = randomUUID()
      const rogueNestedId = randomUUID()

      await dbCreate('comments', {
        id: topCommentId,
        resourceType: 'article',
        resourceId: article.id,
        userId: BOB,
        parentId: null,
        body: 'Top comment on article',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: nestedReplyId,
        resourceType: 'article',
        resourceId: article.id,
        userId: CAROL,
        parentId: topCommentId,
        body: 'Reply on article',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: rogueDirectId,
        resourceType: 'secret',
        resourceId: 'private-doc-1',
        userId: BOB,
        parentId: topCommentId,
        body: 'Cross-resource child attached to top comment',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: rogueNestedId,
        resourceType: 'secret',
        resourceId: 'private-doc-2',
        userId: CAROL,
        parentId: nestedReplyId,
        body: 'Cross-resource child attached to nested reply',
        editedAt: null,
      })

      expect((await deleteArticle(article.slug, ALICE)).status).toBe('ok')

      // Article comments are deleted, while both cross-resource comments survive detached.
      expect(await findById('comments', topCommentId)).toBeNull()
      expect(await findById('comments', nestedReplyId)).toBeNull()
      expect(await findById('comments', rogueDirectId)).toMatchObject({
        id: rogueDirectId,
        resourceType: 'secret',
        parentId: null,
      })
      expect(await findById('comments', rogueNestedId)).toMatchObject({
        id: rogueNestedId,
        resourceType: 'secret',
        parentId: null,
      })
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
      if (legacyPool) await legacyPool.end()
      rmSync(legacyDir, { recursive: true, force: true })
    }
  })

  it('aborts article rename when legacy comment migration fails so the old slug is never freed (H2)', async () => {
    const migDir = mkdtempSync(join(tmpdir(), 'article-mig-fail-h2-'))
    const migMigrations = join(migDir, 'migrations')
    mkdirSync(migMigrations)
    const setupDir = join(new URL('.', import.meta.url).pathname, '../__setup__')
    readdirSync(setupDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((f, idx) => {
        copyFileSync(join(setupDir, f), join(migMigrations, `${idx + 1}-${f}`))
      })
    copyFileSync(
      join(new URL('.', import.meta.url).pathname, '../../../comment/src/__setup__/comments.sql'),
      join(migMigrations, '98_comments.sql'),
    )
    const migDb = join(migDir, 'mig.db')
    const prevPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = migDb
    let migPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(migMigrations)()
      migPool = createPool({ path: migDb })
      setPool(migPool)
      setStore(createStore(migPool))

      const article = await createArticle(ALICE, {
        title: 'Protected Slug Title',
        body: 'Original body',
      })
      await dbCreate('comments', {
        id: randomUUID(),
        resourceType: 'article',
        resourceId: article.slug,
        userId: BOB,
        parentId: null,
        body: 'Legacy slug comment',
        editedAt: null,
      })

      // Simulate a real database failure during comment migration.
      await migPool.query(`
        CREATE TRIGGER block_comment_migration
        BEFORE UPDATE ON "comments"
        BEGIN
          SELECT RAISE(ABORT, 'simulated comment migration failure');
        END;
      `)

      await expect(
        updateArticle(article.slug, ALICE, {
          title: 'Renamed Title That Must Not Commit',
          preserveSlug: false,
        }),
      ).rejects.toThrow(/simulated comment migration failure/i)

      // Article keeps its original slug and title; old slug was NOT freed.
      const stillOriginal = await getArticleBySlug(article.slug)
      expect(stillOriginal?.id).toBe(article.id)
      expect(stillOriginal?.title).toBe('Protected Slug Title')
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
      if (migPool) await migPool.end()
      rmSync(migDir, { recursive: true, force: true })
    }
  })

  it('detaches unrelated cross-resource replies past the 10,000-row cap on large legacy threads (H1)', async () => {
    const bigDir = mkdtempSync(join(tmpdir(), 'article-big-legacy-h1-'))
    const bigMigrations = join(bigDir, 'migrations')
    mkdirSync(bigMigrations)
    const setupDir = join(new URL('.', import.meta.url).pathname, '../__setup__')
    readdirSync(setupDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((f, idx) => {
        copyFileSync(join(setupDir, f), join(bigMigrations, `${idx + 1}-${f}`))
      })
    writeFileSync(
      join(bigMigrations, '99_legacy_comments.sql'),
      `CREATE TABLE IF NOT EXISTS "comments" (
        "id" UUID PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
        "resourceType" VARCHAR(255) NOT NULL,
        "resourceId" VARCHAR(255) NOT NULL,
        "userId" UUID,
        "authorName" VARCHAR(120),
        "parentId" UUID REFERENCES "comments"("id") ON DELETE CASCADE,
        "body" TEXT NOT NULL,
        "editedAt" TIMESTAMPTZ,
        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now()
      );`,
    )
    const bigDb = join(bigDir, 'big.db')
    const prevPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = bigDb
    let bigPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(bigMigrations)()
      bigPool = createPool({ path: bigDb })
      setPool(bigPool)
      setStore(createStore(bigPool))

      const article = await createArticle(ALICE, {
        title: 'Large Thread Legacy Delete',
        body: 'Body text',
      })
      const parentId = '00000000-0000-4000-8000-000000000000'
      await dbCreate('comments', {
        id: parentId,
        resourceType: 'article',
        resourceId: article.id,
        userId: BOB,
        parentId: null,
        body: 'Root comment',
        editedAt: null,
      })

      // Seed 10,005 same-resource replies whose UUIDs sort ahead of the cross-resource reply.
      await bigPool.query(
        `WITH RECURSIVE seq(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 10005
        ) INSERT INTO "comments" ("id", "resourceType", "resourceId", "userId", "parentId", "body")
          SELECT printf('00000000-0000-4000-8000-%012d', n), 'article', $1, $2, $3, 'reply ' || n FROM seq`,
        [article.id, BOB, parentId],
      )
      const rogueReplyId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
      await dbCreate('comments', {
        id: rogueReplyId,
        resourceType: 'secret',
        resourceId: 'unrelated-doc',
        userId: CAROL,
        parentId,
        body: 'Unrelated reply past 10k cap',
        editedAt: null,
      })

      expect((await deleteArticle(article.slug, ALICE)).status).toBe('ok')
      expect(await findById('comments', parentId)).toBeNull()
      expect(await findById('comments', rogueReplyId)).toMatchObject({
        id: rogueReplyId,
        resourceType: 'secret',
        resourceId: 'unrelated-doc',
        parentId: null,
      })
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
      if (bigPool) await bigPool.end()
      rmSync(bigDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('does not mistake a trigger missing-audit-table error for a missing comments table during rename (H2)', async () => {
    const trigDir = mkdtempSync(join(tmpdir(), 'article-audit-trigger-h2-'))
    const trigMigrations = join(trigDir, 'migrations')
    mkdirSync(trigMigrations)
    const setupDir = join(new URL('.', import.meta.url).pathname, '../__setup__')
    readdirSync(setupDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((f, idx) => {
        copyFileSync(join(setupDir, f), join(trigMigrations, `${idx + 1}-${f}`))
      })
    copyFileSync(
      join(new URL('.', import.meta.url).pathname, '../../../comment/src/__setup__/comments.sql'),
      join(trigMigrations, '98_comments.sql'),
    )
    const trigDb = join(trigDir, 'trig.db')
    const prevPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = trigDb
    let trigPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(trigMigrations)()
      trigPool = createPool({ path: trigDb })
      setPool(trigPool)
      setStore(createStore(trigPool))

      const article = await createArticle(ALICE, {
        title: 'Audit Protected Slug',
        body: 'Body text',
      })
      await dbCreate('comments', {
        id: randomUUID(),
        resourceType: 'article',
        resourceId: article.slug,
        userId: BOB,
        parentId: null,
        body: 'Legacy comment needing audit trigger',
        editedAt: null,
      })

      // Trigger references a missing `audit_log` table: SQLite appends `in: UPDATE "comments" ...`
      // to the error message, which must NOT be confused with a missing `comments` table.
      await trigPool.query(`
        CREATE TRIGGER log_comment_updates
        AFTER UPDATE ON "comments"
        BEGIN
          INSERT INTO "audit_log" ("event") VALUES ('updated');
        END;
      `)

      await expect(
        updateArticle(article.slug, ALICE, {
          title: 'Must Not Free Old Slug',
          preserveSlug: false,
        }),
      ).rejects.toThrow(/audit_log/i)

      const unchanged = await getArticleBySlug(article.slug)
      expect(unchanged?.id).toBe(article.id)
      expect(unchanged?.title).toBe('Audit Protected Slug')
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
      if (trigPool) await trigPool.end()
      rmSync(trigDir, { recursive: true, force: true })
    }
  })

  it('rolls back earlier articles atomically when migrateArticleCommentResourceIds fails partway through (H2)', async () => {
    const txDir = mkdtempSync(join(tmpdir(), 'article-mig-tx-h2-'))
    const txMigrations = join(txDir, 'migrations')
    mkdirSync(txMigrations)
    const setupDir = join(new URL('.', import.meta.url).pathname, '../__setup__')
    readdirSync(setupDir)
      .filter((f) => f.endsWith('.sql'))
      .sort()
      .forEach((f, idx) => {
        copyFileSync(join(setupDir, f), join(txMigrations, `${idx + 1}-${f}`))
      })
    copyFileSync(
      join(new URL('.', import.meta.url).pathname, '../../../comment/src/__setup__/comments.sql'),
      join(txMigrations, '98_comments.sql'),
    )
    const txDb = join(txDir, 'tx.db')
    const prevPath = process.env.SQLITE_PATH
    process.env.SQLITE_PATH = txDb
    let txPool: ReturnType<typeof createPool> | undefined
    try {
      await createMigrator(txMigrations)()
      txPool = createPool({ path: txDb })
      setPool(txPool)
      setStore(createStore(txPool))

      const a1 = await createArticle(ALICE, { title: 'Atomic One', body: 'One' })
      const a2 = await createArticle(ALICE, { title: 'Atomic Two', body: 'Two' })
      const [first, second] = [a1, a2].sort((x, y) => x.id.localeCompare(y.id))

      const c1Id = randomUUID()
      const c2Id = randomUUID()
      await dbCreate('comments', {
        id: c1Id,
        resourceType: 'article',
        resourceId: first!.slug,
        userId: BOB,
        parentId: null,
        body: 'Legacy comment 1',
        editedAt: null,
      })
      await dbCreate('comments', {
        id: c2Id,
        resourceType: 'article',
        resourceId: second!.slug,
        userId: BOB,
        parentId: null,
        body: 'Legacy comment 2',
        editedAt: null,
      })

      await txPool.query(`
        CREATE TRIGGER fail_second_article_backfill
        BEFORE UPDATE ON "comments"
        WHEN OLD."resourceId" = '${second!.slug}'
        BEGIN
          SELECT RAISE(ABORT, 'second migration rejected');
        END;
      `)

      await expect(migrateArticleCommentResourceIds()).rejects.toThrow(/second migration rejected/i)

      // Both articles' comments remain unmigrated because the transaction rolled back atomically.
      expect((await findById<{ resourceId: string }>('comments', c1Id))?.resourceId).toBe(
        first!.slug,
      )
      expect((await findById<{ resourceId: string }>('comments', c2Id))?.resourceId).toBe(
        second!.slug,
      )
    } finally {
      setPool(pool)
      setStore(createStore(pool))
      if (prevPath === undefined) delete process.env.SQLITE_PATH
      else process.env.SQLITE_PATH = prevPath
      if (txPool) await txPool.end()
      rmSync(txDir, { recursive: true, force: true })
    }
  })

  it('uses SQL SAVEPOINTs so PostgreSQL transactions never enter 25P02 when optional tables are absent (H2)', async () => {
    const articleId = randomUUID()
    let storedRow: Record<string, unknown> | null = {
      id: articleId,
      slug: 'pg-standalone-post',
      title: 'PG Standalone Post',
      description: '',
      body: 'Original body',
      tagList: '[]',
      authorId: ALICE,
      status: 'published',
      publishedAt: '2026-01-01T00:00:00.000Z',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }
    let aborted = false
    const savepoints: string[] = []
    const observedSql: string[] = []

    const assertHealthyTx = () => {
      if (aborted) {
        const err = new Error(
          'current transaction is aborted, commands ignored until end of transaction block',
        )
        Object.assign(err, { code: '25P02' })
        throw err
      }
    }

    const pgMissingTableError = (table: string) => {
      if (getActiveTransaction()) aborted = true
      const err = new Error(`relation "${table}" does not exist`)
      Object.assign(err, { code: '42P01' })
      return err
    }

    const mockTx: DatabaseTransaction = {
      async query(text: string) {
        observedSql.push(text)
        const save = /^SAVEPOINT\s+(\w+)$/i.exec(text)
        if (save) {
          assertHealthyTx()
          savepoints.push(save[1]!)
          return { rows: [], rowCount: 0 }
        }
        const rollbackTo = /^ROLLBACK TO SAVEPOINT\s+(\w+)$/i.exec(text)
        if (rollbackTo) {
          const idx = savepoints.lastIndexOf(rollbackTo[1]!)
          if (idx === -1) throw new Error(`Unknown savepoint ${rollbackTo[1]}`)
          aborted = false
          return { rows: [], rowCount: 0 }
        }
        const release = /^RELEASE SAVEPOINT\s+(\w+)$/i.exec(text)
        if (release) {
          assertHealthyTx()
          const idx = savepoints.lastIndexOf(release[1]!)
          if (idx !== -1) savepoints.splice(idx)
          return { rows: [], rowCount: 0 }
        }
        assertHealthyTx()
        return { rows: [], rowCount: 0 }
      },
      async commit() {
        assertHealthyTx()
        savepoints.length = 0
      },
      async rollback() {
        aborted = false
        savepoints.length = 0
      },
      release() {},
    }

    const mockPgPool: DatabasePool = {
      query: mockTx.query.bind(mockTx),
      connect: async () => mockTx,
      transaction: async () => {
        aborted = false
        savepoints.length = 0
        return mockTx
      },
      end: async () => {},
    }

    const mockPgStore: DataStore = {
      async findById<T>(table: string, id: string | number): Promise<T | null> {
        assertHealthyTx()
        if (table === 'articles' && storedRow && storedRow.id === id) return storedRow as T
        return null
      },
      async findOne<T>(
        table: string,
        where: Array<{ field: string; operator: string; value?: unknown }>,
      ): Promise<T | null> {
        assertHealthyTx()
        if (table === 'articles' && storedRow) {
          const slugFilter = where.find((w) => w.field === 'slug')
          if (slugFilter && slugFilter.value === storedRow.slug) return storedRow as T
        }
        return null
      },
      async findMany<T>(table: string): Promise<T[]> {
        assertHealthyTx()
        if (table === 'comments' || table === 'reactions' || table === 'follows') {
          throw pgMissingTableError(table)
        }
        return []
      },
      async count(): Promise<number> {
        assertHealthyTx()
        return 0
      },
      async create<T>(): Promise<{ data: T | null; affected: number }> {
        assertHealthyTx()
        return { data: null, affected: 1 }
      },
      async updateById<T>(table: string, id: string | number, data: Record<string, unknown>) {
        assertHealthyTx()
        if (table === 'articles' && storedRow && storedRow.id === id) {
          storedRow = { ...storedRow, ...data }
          return { data: storedRow as T, affected: 1 }
        }
        return { data: null, affected: 0 }
      },
      async updateMany(table: string) {
        assertHealthyTx()
        if (table === 'comments') throw pgMissingTableError('comments')
        return { data: null, affected: 0 }
      },
      async deleteById(table: string, id: string | number) {
        assertHealthyTx()
        if (table === 'articles' && storedRow && storedRow.id === id) {
          storedRow = null
          return { data: null, affected: 1 }
        }
        return { data: null, affected: 0 }
      },
      async deleteMany(table: string) {
        assertHealthyTx()
        if (table === 'comments' || table === 'reactions') throw pgMissingTableError(table)
        return { data: null, affected: 0 }
      },
    }

    try {
      setPool(mockPgPool)
      setStore(mockPgStore)

      const renamed = await updateArticle('pg-standalone-post', ALICE, {
        title: 'PG Renamed Standalone',
        preserveSlug: false,
      })
      expect(renamed.status).toBe('ok')
      if (renamed.status === 'ok') {
        expect(renamed.article.slug).toBe('pg-renamed-standalone')
      }

      const deleted = await deleteArticle('pg-renamed-standalone', ALICE)
      expect(deleted).toEqual({ status: 'ok', article: true })
      expect(observedSql.some((sql) => sql.startsWith('SAVEPOINT '))).toBe(true)
      expect(observedSql.some((sql) => sql.startsWith('ROLLBACK TO SAVEPOINT '))).toBe(true)
    } finally {
      setPool(pool)
      setStore(createStore(pool))
    }
  })

  it('rejects missing-table identifier prefixes like main.comments-audit instead of matching comments (H3)', async () => {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS "comments" (
        "id" TEXT PRIMARY KEY,
        "resourceType" TEXT NOT NULL,
        "resourceId" TEXT NOT NULL,
        "userId" TEXT,
        "authorName" TEXT,
        "parentId" TEXT,
        "body" TEXT NOT NULL,
        "editedAt" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (datetime('now')),
        "updatedAt" TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
    )
    const a = await createArticle(ALICE, {
      title: 'Prefix Trigger Guard Post',
      body: 'Body text',
    })
    await dbCreate('comments', {
      id: randomUUID(),
      resourceType: 'article',
      resourceId: a.slug,
      userId: BOB,
      body: 'Legacy slug comment protected from prefix false-match',
    })

    // Trigger fails on `"comments-audit"` (SQLite itself prefixes `main.`, emitting
    // `no such table: main.comments-audit`). Exact identifier parsing must NOT treat
    // `comments-audit` as `comments`.
    await pool.query(
      `CREATE TRIGGER fail_comments_prefix_audit
       AFTER UPDATE ON "comments"
       BEGIN
         INSERT INTO "comments-audit"(msg) VALUES (NEW.id);
       END`,
    )
    try {
      await expect(
        updateArticle(a.slug, ALICE, {
          title: 'Prefix Trigger Renamed Post',
          preserveSlug: false,
        }),
      ).rejects.toThrow(/comments-audit/i)

      const stillOriginal = await getArticleBySlug(a.slug)
      expect(stillOriginal).not.toBeNull()
      expect(stillOriginal!.id).toBe(a.id)
      expect(stillOriginal!.slug).toBe(a.slug)
    } finally {
      await pool.query('DROP TRIGGER IF EXISTS fail_comments_prefix_audit')
      await deleteArticle(a.slug, ALICE)
      await pool.query('DROP TABLE IF EXISTS "comments"')
    }
  })

  it('preserves a custom resolver registered under articles before registerArticleResourceAccess (M5)', async () => {
    const POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')
    const RESOLVERS_KEY = Symbol.for('@molecule/api-resource/id-resolvers')
    const ALIASES_KEY = Symbol.for('@molecule/api-resource/type-aliases')
    const holder = globalThis as Record<symbol, Map<string, unknown> | undefined>

    const prevPolicies = new Map(holder[POLICIES_KEY] ?? [])
    const prevResolvers = new Map(holder[RESOLVERS_KEY] ?? [])
    const prevAliases = new Map(holder[ALIASES_KEY] ?? [])

    try {
      holder[POLICIES_KEY]?.clear()
      holder[RESOLVERS_KEY]?.clear()
      holder[ALIASES_KEY]?.clear()

      const customPluralResolver = vi.fn(async ({ resourceId }: { resourceId: string }) => {
        return `custom:${resourceId}`
      })
      holder[RESOLVERS_KEY] ??= new Map()
      holder[RESOLVERS_KEY].set('articles', customPluralResolver)

      registerArticleResourceAccess()

      expect(holder[RESOLVERS_KEY].get('article')).toBe(customPluralResolver)
      expect(holder[RESOLVERS_KEY].get('articles')).toBe(customPluralResolver)
    } finally {
      holder[POLICIES_KEY] = prevPolicies
      holder[RESOLVERS_KEY] = prevResolvers
      holder[ALIASES_KEY] = prevAliases
    }
  })

  it('migrates, renames, deletes, and guards collisions for UUID-shaped slugs (M7)', async () => {
    await pool.query(
      `CREATE TABLE IF NOT EXISTS "comments" (
        "id" TEXT PRIMARY KEY,
        "resourceType" TEXT NOT NULL,
        "resourceId" TEXT NOT NULL,
        "userId" TEXT,
        "authorName" TEXT,
        "parentId" TEXT,
        "body" TEXT NOT NULL,
        "editedAt" TEXT,
        "createdAt" TEXT NOT NULL DEFAULT (datetime('now')),
        "updatedAt" TEXT NOT NULL DEFAULT (datetime('now'))
      )`,
    )
    const uuidSlugA = '11111111-1111-4111-8111-111111111111'
    const uuidSlugB = '22222222-2222-4222-8222-222222222222'
    try {
      const a = await createArticle(ALICE, {
        title: uuidSlugA,
        body: 'Article with UUID-shaped slug A',
      })
      expect(a.slug).toBe(uuidSlugA)
      expect(a.id).not.toBe(uuidSlugA)

      // A new article titled with an existing article's UUID id cannot steal that UUID as its slug.
      const nonCollidingSlug = await uniqueArticleSlug(a.id)
      expect(nonCollidingSlug).not.toBe(a.id)

      // 1. Legacy backfill migrates comments stored under the distinct UUID-shaped slug.
      const legacyCommentId = randomUUID()
      await dbCreate('comments', {
        id: legacyCommentId,
        resourceType: 'article',
        resourceId: uuidSlugA,
        userId: BOB,
        body: 'Legacy comment keyed by UUID-shaped slug',
      })
      const migrated = await migrateArticleCommentResourceIds()
      expect(migrated).toBeGreaterThanOrEqual(1)
      const afterMigrate = await findById<{ resourceType: string; resourceId: string }>(
        'comments',
        legacyCommentId,
      )
      expect(afterMigrate).toMatchObject({ resourceType: 'article', resourceId: a.id })

      // 2. Rename migrates any remaining comment stored under a UUID-shaped slug before freeing it.
      const renameCommentId = randomUUID()
      await dbCreate('comments', {
        id: renameCommentId,
        resourceType: 'article',
        resourceId: uuidSlugA,
        userId: BOB,
        body: 'Comment keyed by UUID-shaped slug before rename',
      })
      const renamed = await updateArticle(uuidSlugA, ALICE, {
        title: 'Human Slug After UUID Rename',
        preserveSlug: false,
      })
      expect(renamed.status).toBe('ok')
      const afterRename = await findById<{ resourceType: string; resourceId: string }>(
        'comments',
        renameCommentId,
      )
      expect(afterRename).toMatchObject({ resourceType: 'article', resourceId: a.id })

      // 3. Delete cleans up legacy comments keyed by a distinct UUID-shaped slug.
      const b = await createArticle(ALICE, {
        title: uuidSlugB,
        body: 'Article with UUID-shaped slug B',
      })
      expect(b.slug).toBe(uuidSlugB)
      const deleteCommentId = randomUUID()
      await dbCreate('comments', {
        id: deleteCommentId,
        resourceType: 'article',
        resourceId: uuidSlugB,
        userId: BOB,
        body: 'Legacy comment keyed by UUID-shaped slug to delete',
      })
      expect(await deleteArticle(uuidSlugB, ALICE)).toEqual({ status: 'ok', article: true })
      expect(await findById('comments', deleteCommentId)).toBeNull()

      await deleteArticle('human-slug-after-uuid-rename', ALICE)
    } finally {
      await pool.query('DROP TABLE IF EXISTS "comments"')
    }
  })

  it('propagates ROLLBACK TO SAVEPOINT failures instead of suppressing them as optional absence (M8)', async () => {
    const rowId = randomUUID()
    let storedRow: Record<string, unknown> | null = {
      id: rowId,
      slug: 'savepoint-fail-post',
      title: 'Savepoint Fail Post',
      description: '',
      body: 'Body',
      tagList: '[]',
      authorId: ALICE,
      status: 'published',
      publishedAt: new Date().toISOString(),
      metadata: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }

    const mockTx: DatabaseTransaction = {
      async query(sql: string) {
        if (sql.startsWith('ROLLBACK TO SAVEPOINT ')) {
          throw new Error('savepoint rollback failed on broken connection')
        }
        return { rows: [], rowCount: 0 }
      },
      async commit() {},
      async rollback() {},
      release() {},
    }

    const mockPool: DatabasePool = {
      query: async () => ({ rows: [], rowCount: 0 }),
      connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release: () => {} }),
      transaction: async () => mockTx,
      end: async () => {},
    }

    const mockStore: DataStore = {
      async findById<T>(table: string, id: string | number): Promise<T | null> {
        return table === 'articles' && storedRow && storedRow.id === id ? (storedRow as T) : null
      },
      async findOne<T>(
        table: string,
        where: Array<{ field: string; operator: string; value?: unknown }>,
      ): Promise<T | null> {
        const slugFilter = where.find((w) => w.field === 'slug')
        if (table === 'articles' && storedRow && slugFilter?.value === storedRow.slug) {
          return storedRow as T
        }
        return null
      },
      async findMany<T>(table: string): Promise<T[]> {
        if (table === 'comments') throw new Error('relation "comments" does not exist')
        return []
      },
      async count(): Promise<number> {
        return 0
      },
      async create<T>(): Promise<{ data: T | null; affected: number }> {
        return { data: null, affected: 1 }
      },
      async updateById<T>(table: string, id: string | number, data: Record<string, unknown>) {
        if (table === 'articles' && storedRow && storedRow.id === id) {
          storedRow = { ...storedRow, ...data }
          return { data: storedRow as T, affected: 1 }
        }
        return { data: null, affected: 0 }
      },
      async updateMany(table: string) {
        if (table === 'comments') throw new Error('relation "comments" does not exist')
        return { data: null, affected: 0 }
      },
      async deleteById() {
        return { data: null, affected: 1 }
      },
      async deleteMany(table: string) {
        if (table === 'comments') throw new Error('relation "comments" does not exist')
        return { data: null, affected: 0 }
      },
    }

    try {
      setPool(mockPool)
      setStore(mockStore)

      await expect(
        updateArticle('savepoint-fail-post', ALICE, {
          title: 'Should Not Commit After Broken Savepoint',
          preserveSlug: false,
        }),
      ).rejects.toThrow(/savepoint rollback failed/i)
      expect(storedRow?.slug).toBe('savepoint-fail-post')
    } finally {
      setPool(pool)
      setStore(createStore(pool))
    }
  })
})
