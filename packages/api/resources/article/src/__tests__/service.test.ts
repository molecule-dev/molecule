/**
 * The article service against a real database: the SQLite bond and this
 * package's own `src/__setup__/` files (which include the `reactions` and
 * `follows` tables it reads), applied the way a scaffolded app applies them on
 * boot.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { findMany, setStore } from '@molecule/api-database'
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
  popularTags,
  registerArticleResourceAccess,
  setFavorite,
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
})
