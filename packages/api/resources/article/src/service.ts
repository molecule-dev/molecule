/**
 * Article business logic.
 *
 * Every read and write goes through the abstract DataStore
 * (`@molecule/api-database`). Favorites are `favorite` reactions
 * (`@molecule/api-resource-reaction`, resource type {@link ARTICLE_RESOURCE_TYPE})
 * and the feed reads who a user follows from `@molecule/api-resource-follow`'s
 * `follows` table, so an app that already uses those packages sees the same
 * favorites and follows everywhere.
 *
 * @module
 */

import { z } from 'zod'

import type { OrderBy, WhereCondition } from '@molecule/api-database'
import {
  count,
  create as dbCreate,
  deleteById,
  deleteMany,
  findById,
  findMany,
  findOne,
  updateById,
} from '@molecule/api-database'
import type * as ApiSearch from '@molecule/api-search'
import { uniqueSlug } from '@molecule/api-slug'

import type {
  Article,
  ArticleAuthor,
  ArticleRow,
  ArticleStatus,
  CreateArticleInput,
  ListArticlesOptions,
  PaginatedArticles,
  TagCount,
  UpdateArticleInput,
} from './types.js'
import { createArticleSchema, updateArticleSchema } from './validation.js'

const ARTICLES = 'articles'
const ARTICLE_TAGS = 'article_tags'
const REACTIONS = 'reactions'
const FOLLOWS = 'follows'
const PUBLIC_PROFILES_KEY = Symbol.for('@molecule/api-resource/public-profiles')
const ARTICLE_SEARCH_INDEX = 'articles'
const ARTICLE_SEARCH_SCHEMA = {
  fields: {
    title: 'text' as const,
    description: 'text' as const,
    body: 'text' as const,
    tagList: 'text' as const,
  },
  searchableFields: ['title', 'description', 'body', 'tagList'],
}
const HAS_SEARCH_TOKEN = /[\p{L}\p{N}]/u
const UUID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

type OptionalSearchModule = typeof ApiSearch

let cachedSearchModule: Promise<OptionalSearchModule | null> | null = null

/** Load optional `@molecule/api-search` once when installed. */
async function getOptionalSearch(): Promise<OptionalSearchModule | null> {
  if (!cachedSearchModule) {
    cachedSearchModule = import('@molecule/api-search').catch((_error) => {
      // Optional peer: fall back to database ilike search when `@molecule/api-search` is not installed.
      return null
    })
  }
  const mod = await cachedSearchModule
  if (!mod || !mod.hasProvider()) return null
  return mod
}

/** Upsert an article into the bonded search provider when one is configured. */
async function syncArticleSearch(row: ArticleRow, tags: string[]): Promise<void> {
  const mod = await getOptionalSearch()
  if (!mod) return
  await mod.createIndex(ARTICLE_SEARCH_INDEX, ARTICLE_SEARCH_SCHEMA)
  await mod.index(ARTICLE_SEARCH_INDEX, row.id, {
    title: row.title,
    description: row.description ?? '',
    body: row.body,
    tagList: tags,
  })
}

/** Remove an article from the bonded search provider when one is configured. */
async function removeArticleSearch(id: string): Promise<void> {
  const mod = await getOptionalSearch()
  if (!mod) return
  try {
    await mod.deleteDocument(ARTICLE_SEARCH_INDEX, id)
  } catch (_error) {
    // Ignore when the index has not been created yet (e.g. article inserted before search was bonded).
  }
}

/** Collect matching article IDs from the bonded search provider across bounded pages. */
async function searchArticleIds(mod: OptionalSearchModule, text: string): Promise<string[]> {
  await mod.createIndex(ARTICLE_SEARCH_INDEX, ARTICLE_SEARCH_SCHEMA)
  const ids: string[] = []
  const perPage = 1_000
  for (let page = 1; ; page++) {
    const result = await mod.search(ARTICLE_SEARCH_INDEX, { text, page, perPage })
    for (const hit of result.hits) ids.push(hit.id)
    if (ids.length >= result.total || result.hits.length < perPage) break
  }
  return ids
}

// Service callers can import tags in bulk. The HTTP schemas cap a single request.
const serviceTags = z.array(z.string()).optional()
const createInput = createArticleSchema.extend({ tagList: serviceTags })
const updateInput = updateArticleSchema.extend({ tagList: serviceTags })

/** The resource type favorites and comments on articles are stored under. */
export const ARTICLE_RESOURCE_TYPE = 'article'

/** The reaction type a favorite is stored as. */
export const FAVORITE_REACTION = 'favorite'

/**
 * Slugs the routes use for themselves (`/articles/feed`, `/articles/tags`): an
 * article titled "Feed" gets `feed-2`, or its page would be unreachable.
 */
export const RESERVED_ARTICLE_SLUGS: ReadonlySet<string> = new Set(['feed', 'tags'])

/**
 * Find a free slug in this package's articles table without writing an article.
 * Uses the same normalization, reserved route slugs and fallback as createArticle
 * and updateArticle. This is a lookup, not a reservation: keep the table's UNIQUE
 * index and retry a conflicting insert. For another table use api-slug's
 * uniqueSlugInTable instead.
 *
 * @param title - The article title.
 * @param excludeId - The existing article's id, so it may keep its own slug on update.
 * @returns An unused article slug; empty normalized titles use `article`.
 */
export function uniqueArticleSlug(title: string, excludeId?: string): Promise<string> {
  return uniqueSlug(
    title,
    async (slug) => {
      if (RESERVED_ARTICLE_SLUGS.has(slug)) return true
      const row = await findOne<{ id: string }>(ARTICLES, [
        { field: 'slug', operator: '=', value: slug },
      ])
      return row != null && row.id !== excludeId
    },
    { fallback: 'article' },
  )
}

let lastCreatedMs = 0

/**
 * A creation time later than every earlier one from this process: two
 * articles created in the same millisecond must still sort newest first.
 *
 * @returns The ISO time.
 */
const nextCreatedAt = (): string => {
  lastCreatedMs = Math.max(Date.now(), lastCreatedMs + 1)
  return new Date(lastCreatedMs).toISOString()
}

/**
 * An update time strictly later than the row's last one: an edit in the same
 * millisecond (or the same second, on a store that keeps seconds) as the create
 * must still show a changed `updatedAt`.
 *
 * @param previous - The row's current `updatedAt`, as stored.
 * @returns The ISO time.
 */
const nextUpdatedAt = (previous: unknown): string => {
  const before = previous instanceof Date ? previous.getTime() : Date.parse(String(previous ?? ''))
  return new Date(Math.max(Date.now(), Number.isFinite(before) ? before + 1 : 0)).toISOString()
}

/** Largest page a list returns. */
export const MAX_ARTICLES_PAGE = 100

const pageOf = (options: {
  limit?: number
  offset?: number
}): { limit: number; offset: number } => ({
  limit: Math.min(MAX_ARTICLES_PAGE, Math.max(1, Math.floor(options.limit ?? 20))),
  offset: Math.max(0, Math.floor(options.offset ?? 0)),
})

const parseTags = (raw: string): string[] => {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === 'string') : []
  } catch (_error) {
    // A row written outside this package with a non-JSON tagList has no tags to show.
    return []
  }
}

const parseMetadata = (raw: unknown): Record<string, unknown> | undefined => {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>
    return Object.keys(record).length > 0 ? record : undefined
  }
  if (typeof raw !== 'string' || !raw.trim() || raw === '{}') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      return Object.keys(record).length > 0 ? record : undefined
    }
    return undefined
  } catch (_error) {
    // Malformed metadata written outside this package is ignored rather than breaking reads.
    return undefined
  }
}

/** Distinct, trimmed tag names in the order given. */
const cleanTags = (tags: readonly string[] | undefined): string[] => [
  ...new Set((tags ?? []).map((t) => t.trim()).filter(Boolean)),
]

/**
 * Turn stored rows into {@link Article}s: decoded tags, favorite counts and the
 * viewer's own favorites, in two queries for the whole page.
 *
 * @param rows - Article rows.
 * @param viewerId - The viewing user, if any; null and undefined are anonymous.
 * @returns The articles, in the order given.
 */
export async function hydrateArticles(
  rows: ArticleRow[],
  viewerId?: string | null,
): Promise<Article[]> {
  if (rows.length === 0) return []
  let favorites: Array<{ resourceId: string; userId: string }>
  try {
    favorites = await findMany<{ resourceId: string; userId: string }>(REACTIONS, {
      where: [
        { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
        { field: 'type', operator: '=', value: FAVORITE_REACTION },
        { field: 'resourceId', operator: 'in', value: rows.map((r) => r.id) },
      ],
      select: ['resourceId', 'userId'],
    })
  } catch (_error) {
    // Reactions table is optional when `@molecule/api-resource-reaction` is not installed.
    favorites = []
  }
  const counts = new Map<string, number>()
  const mine = new Set<string>()
  for (const f of favorites) {
    counts.set(f.resourceId, (counts.get(f.resourceId) ?? 0) + 1)
    if (viewerId && f.userId === viewerId) mine.add(f.resourceId)
  }
  const profilesLoader = (
    globalThis as typeof globalThis & {
      [PUBLIC_PROFILES_KEY]?: (userIds: readonly string[]) => Promise<Map<string, ArticleAuthor>>
    }
  )[PUBLIC_PROFILES_KEY]
  let profiles = new Map<string, ArticleAuthor>()
  if (profilesLoader) {
    try {
      profiles = await profilesLoader(rows.map((row) => row.authorId))
    } catch (_error) {
      // Users table may be absent in isolated article-only unit tests.
      profiles = new Map()
    }
  }
  return rows.map((row) => {
    const status: ArticleStatus = row.status === 'draft' ? 'draft' : 'published'
    const publishedAt = status === 'published' ? (row.publishedAt ?? row.createdAt) : null
    const author = profiles.get(row.authorId)
    const metadata = parseMetadata(row.metadata)
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      description: row.description ?? '',
      body: row.body,
      tagList: parseTags(row.tagList),
      authorId: row.authorId,
      ...(author ? { author } : {}),
      status,
      publishedAt,
      ...(metadata ? { metadata } : {}),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      favoritesCount: counts.get(row.id) ?? 0,
      favorited: mine.has(row.id),
    }
  })
}

/**
 * The order a reader of `article_tags` sees: the order the article gave its tags
 * in, then the tag name to break the tie a row written outside this package (no
 * `position`) would otherwise leave to the database.
 */
const TAGS_IN_ARTICLE_ORDER: OrderBy[] = [
  { field: 'position', direction: 'asc' },
  { field: 'tag', direction: 'asc' },
]

const writeTags = async (articleId: string, tags: string[]): Promise<void> => {
  await deleteMany(ARTICLE_TAGS, [{ field: 'articleId', operator: '=', value: articleId }])
  // `position` is the array index so the join table keeps the submitted order —
  // a reader of it (the tag filter below, an app's own query) must not depend on
  // the row order the database happens to return.
  for (const [position, tag] of tags.entries()) {
    await dbCreate(ARTICLE_TAGS, { articleId, tag, position })
  }
}

/**
 * Create an article with a unique slug derived from its title.
 *
 * `createdAt` and `updatedAt` are stamped by this call and strictly increase
 * within the process, so two articles created in the same millisecond still
 * list newest first — callers never write these columns.
 *
 * @param authorId - The writing user.
 * @param input - Title, body, optional description and tags.
 * @returns The created article.
 */
export async function createArticle(authorId: string, input: CreateArticleInput): Promise<Article> {
  const { title, description, body, tagList, status, metadata } = createInput.parse(input)
  const slug = await uniqueArticleSlug(title)
  const tags = cleanTags(tagList)
  const articleStatus: ArticleStatus = status ?? 'published'
  // Written here rather than left to the column default: the default is
  // millisecond-precision, so two articles created inside the same millisecond
  // would still tie and "newest first" would come back in either order. This one
  // is strictly increasing per process (see nextCreatedAt).
  const now = nextCreatedAt()
  const result = await dbCreate<ArticleRow>(ARTICLES, {
    slug,
    title,
    description: description ?? '',
    body,
    tagList: JSON.stringify(tags),
    authorId,
    status: articleStatus,
    publishedAt: articleStatus === 'published' ? now : null,
    ...(metadata !== undefined ? { metadata: JSON.stringify(metadata) } : {}),
    createdAt: now,
    updatedAt: now,
  })
  const row = result.data!
  await writeTags(row.id, tags)
  await syncArticleSearch(row, tags)
  const [article] = await hydrateArticles([row], authorId)
  return article
}

/**
 * The stored row for a slug.
 *
 * @param slug - The article slug.
 * @returns The row, or null.
 */
export async function findArticleRow(slug: string): Promise<ArticleRow | null> {
  return findOne<ArticleRow>(ARTICLES, [{ field: 'slug', operator: '=', value: slug }])
}

/**
 * An article by slug. Drafts are visible only to their author (`viewerId === row.authorId`);
 * any other viewer receives `null`.
 *
 * @param slug - The article slug.
 * @param viewerId - The viewing user, for `favorited` and draft visibility; null or omitted is anonymous.
 * @returns The article, or null.
 */
export async function getArticleBySlug(
  slug: string,
  viewerId?: string | null,
): Promise<Article | null> {
  const row = await findArticleRow(slug)
  if (!row) return null
  if (row.status === 'draft' && row.authorId !== viewerId) return null
  const [article] = await hydrateArticles([row], viewerId)
  return article
}

/**
 * An article by immutable ID. Drafts are visible only to their author
 * (`viewerId === row.authorId`); any other viewer receives `null`.
 *
 * @param id - The article UUID.
 * @param viewerId - The viewing user, for `favorited` and draft visibility; null or omitted is anonymous.
 * @returns The article, or null.
 */
export async function getArticleById(
  id: string,
  viewerId?: string | null,
): Promise<Article | null> {
  const row = await findById<ArticleRow>(ARTICLES, id)
  if (!row) return null
  if (row.status === 'draft' && row.authorId !== viewerId) return null
  const [article] = await hydrateArticles([row], viewerId)
  return article
}

const SEARCH_FIELDS = ['title', 'description', 'body', 'tagList'] as const

/**
 * Collect every article id matching a `WhereCondition[]` across bounded pages.
 *
 * @param where - Conditions to apply to `articles`.
 * @returns All matching article ids.
 */
async function findAllArticleIds(where: WhereCondition[]): Promise<string[]> {
  const ids: string[] = []
  const pageSize = 1_000
  for (let offset = 0; ;) {
    const rows = await findMany<{ id: string }>(ARTICLES, {
      where,
      orderBy: [{ field: 'id', direction: 'asc' }],
      select: ['id'],
      limit: pageSize,
      offset,
    })
    for (const row of rows) ids.push(row.id)
    if (rows.length < pageSize) break
    offset += rows.length
  }
  return ids
}

/**
 * Article ids matching the tag, favorited-by and text search filters; `null`
 * when none of those filters are set (no restriction).
 *
 * @param options - The filters.
 * @param baseWhere - Visibility/author conditions to push down into search queries.
 * @returns The allowed ids, or null.
 */
async function filteredIds(
  options: ListArticlesOptions,
  baseWhere: WhereCondition[],
): Promise<string[] | null> {
  let ids: string[] | null = null
  if (options.tag) {
    const rows = await findMany<{ articleId: string }>(ARTICLE_TAGS, {
      where: [{ field: 'tag', operator: '=', value: options.tag }],
      orderBy: TAGS_IN_ARTICLE_ORDER,
      select: ['articleId'],
    })
    ids = rows.map((r) => r.articleId)
  }
  if (options.favoritedBy) {
    let rows: Array<{ resourceId: string }>
    try {
      rows = await findMany<{ resourceId: string }>(REACTIONS, {
        where: [
          { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
          { field: 'type', operator: '=', value: FAVORITE_REACTION },
          { field: 'userId', operator: '=', value: options.favoritedBy },
        ],
        select: ['resourceId'],
      })
    } catch (_error) {
      // Reactions table is optional when `@molecule/api-resource-reaction` is not installed.
      rows = []
    }
    const favorited = new Set(rows.map((r) => r.resourceId))
    ids = (ids ?? [...favorited]).filter((id) => favorited.has(id))
  }
  const search = options.q?.trim()
  if (search) {
    const searchMod = HAS_SEARCH_TOKEN.test(search) ? await getOptionalSearch() : null
    if (searchMod) {
      const matched = new Set(await searchArticleIds(searchMod, search))
      ids = (ids ?? [...matched]).filter((id) => matched.has(id))
    } else {
      const perField = await Promise.all(
        SEARCH_FIELDS.map((field) =>
          findAllArticleIds([...baseWhere, { field, operator: 'ilike', value: search }]),
        ),
      )
      const matched = new Set<string>()
      for (const fieldIds of perField) {
        for (const id of fieldIds) matched.add(id)
      }
      ids = (ids ?? [...matched]).filter((id) => matched.has(id))
    }
  }
  return ids
}

/**
 * Articles newest first, filtered by status, search query, tag, author and who favorited them.
 * Defaults to `'published'` articles only; `'draft'` and `'all'` only include drafts belonging to `viewerId`.
 *
 * @param options - Filters, paging and the viewer.
 * @returns A page of articles and the total matching.
 */
export async function listArticles(options: ListArticlesOptions = {}): Promise<PaginatedArticles> {
  const { limit, offset } = pageOf(options)
  const requestedStatus = options.status ?? 'published'
  let effectiveAuthorId = options.authorId
  let statusFilter: ArticleStatus | null = 'published'

  if (requestedStatus === 'draft') {
    if (!options.viewerId) return { data: [], total: 0, limit, offset }
    if (effectiveAuthorId && effectiveAuthorId !== options.viewerId) {
      return { data: [], total: 0, limit, offset }
    }
    effectiveAuthorId = options.viewerId
    statusFilter = 'draft'
  } else if (requestedStatus === 'all') {
    if (options.viewerId && (!effectiveAuthorId || effectiveAuthorId === options.viewerId)) {
      effectiveAuthorId = options.viewerId
      statusFilter = null
    } else {
      statusFilter = 'published'
    }
  }

  const baseWhere: WhereCondition[] = [
    ...(effectiveAuthorId
      ? [{ field: 'authorId', operator: '=' as const, value: effectiveAuthorId }]
      : []),
    ...(statusFilter ? [{ field: 'status', operator: '=' as const, value: statusFilter }] : []),
  ]
  const ids = await filteredIds(options, baseWhere)
  if (ids !== null && ids.length === 0) return { data: [], total: 0, limit, offset }
  const where: WhereCondition[] = [
    ...baseWhere,
    ...(ids !== null ? [{ field: 'id', operator: 'in' as const, value: ids }] : []),
  ]
  const [rows, total] = await Promise.all([
    findMany<ArticleRow>(ARTICLES, {
      where,
      orderBy: [{ field: 'createdAt', direction: 'desc' }],
      limit,
      offset,
    }),
    count(ARTICLES, where),
  ])
  return { data: await hydrateArticles(rows, options.viewerId), total, limit, offset }
}

/**
 * Articles by the users `userId` follows, newest first.
 *
 * Reads the reader's `follows` rows where `targetType` is `'user'` and matches
 * each row's `targetId` against `articles.authorId`, so the two sides must use
 * the SAME user identity: **`targetId` is the target user's `id` — the value
 * `createArticle` stored in `article.authorId`** — never a username or display
 * handle. A route or handler that receives a username resolves it to that id
 * before calling `follow`; `@molecule/api-resource-follow` stores the identifier
 * it is given unchanged, so a username-keyed follow contributes no articles.
 *
 * @param userId - The reader.
 * @param options - Paging.
 * @returns A page of articles and the total.
 */
export async function getFeed(
  userId: string,
  options: { limit?: number; offset?: number } = {},
): Promise<PaginatedArticles> {
  const { limit, offset } = pageOf(options)
  let follows: Array<{ targetId: string }>
  try {
    follows = await findMany<{ targetId: string }>(FOLLOWS, {
      where: [
        { field: 'followerId', operator: '=', value: userId },
        { field: 'targetType', operator: '=', value: 'user' },
      ],
      select: ['targetId'],
    })
  } catch (_error) {
    // Follows table is optional when `@molecule/api-resource-follow` is not installed.
    return { data: [], total: 0, limit, offset }
  }
  const authors = follows.map((f) => f.targetId)
  if (authors.length === 0) return { data: [], total: 0, limit, offset }
  const where: WhereCondition[] = [
    { field: 'authorId', operator: 'in' as const, value: authors },
    { field: 'status', operator: '=' as const, value: 'published' },
  ]
  const [rows, total] = await Promise.all([
    findMany<ArticleRow>(ARTICLES, {
      where,
      orderBy: [{ field: 'createdAt', direction: 'desc' }],
      limit,
      offset,
    }),
    count(ARTICLES, where),
  ])
  return { data: await hydrateArticles(rows, userId), total, limit, offset }
}

/** The outcome of a change that only the author may make. */
export type AuthorChange<T> =
  { status: 'ok'; article: T } | { status: 'not_found' } | { status: 'forbidden' }

/**
 * Update an article. Only its author may; a changed title gives it a new slug.
 *
 * `updatedAt` always moves strictly past the stored value — even an edit in the
 * same millisecond as the create shows a changed `updatedAt` — so callers never
 * set it themselves.
 *
 * @param slug - The article slug.
 * @param userId - The requesting user.
 * @param input - The fields to change.
 * @returns The updated article, or why not.
 */
export async function updateArticle(
  slug: string,
  userId: string,
  input: UpdateArticleInput,
): Promise<AuthorChange<Article>> {
  const { title, description, body, tagList, status, preserveSlug, metadata } =
    updateInput.parse(input)
  const row = await findArticleRow(slug)
  if (!row) return { status: 'not_found' }
  if (row.authorId !== userId) {
    // Do not leak private draft slug existence via a 403 oracle.
    return row.status === 'draft' ? { status: 'not_found' } : { status: 'forbidden' }
  }
  const updatedAt = nextUpdatedAt(row.updatedAt)
  const currentStatus: ArticleStatus = row.status === 'draft' ? 'draft' : 'published'
  const keepSlug =
    preserveSlug === true ||
    (preserveSlug === 'published' && (currentStatus === 'published' || row.publishedAt !== null))
  const patch: Record<string, unknown> = { updatedAt }
  if (title !== undefined && title !== row.title) {
    patch.title = title
    if (!keepSlug) {
      patch.slug = await uniqueArticleSlug(title, row.id)
    }
  }
  if (description !== undefined) patch.description = description
  if (body !== undefined) patch.body = body
  if (metadata !== undefined) patch.metadata = JSON.stringify(metadata)
  if (status !== undefined && status !== currentStatus) {
    patch.status = status
    patch.publishedAt = status === 'published' ? updatedAt : null
  }
  const tags = tagList !== undefined ? cleanTags(tagList) : null
  if (tags) patch.tagList = JSON.stringify(tags)
  const result = await updateById<ArticleRow>(ARTICLES, row.id, patch)
  if (tags) await writeTags(row.id, tags)
  const updated = (result.data ?? { ...row, ...patch }) as ArticleRow
  await syncArticleSearch(updated, tags ?? parseTags(updated.tagList))
  const [article] = await hydrateArticles([updated], userId)
  return { status: 'ok', article }
}

/**
 * Delete an article and its tags and favorites. Only its author may.
 *
 * @param slug - The article slug.
 * @param userId - The requesting user.
 * @returns Whether it was deleted, or why not.
 */
export async function deleteArticle(slug: string, userId: string): Promise<AuthorChange<true>> {
  const row = await findArticleRow(slug)
  if (!row) return { status: 'not_found' }
  if (row.authorId !== userId) {
    // Do not leak private draft slug existence via a 403 oracle.
    return row.status === 'draft' ? { status: 'not_found' } : { status: 'forbidden' }
  }
  await deleteMany(ARTICLE_TAGS, [{ field: 'articleId', operator: '=', value: row.id }])
  try {
    await deleteMany('comments', [
      { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
      { field: 'resourceId', operator: '=', value: row.id },
    ])
  } catch (_error) {
    // Comments table is optional when `@molecule/api-resource-comment` is not installed.
  }
  try {
    await deleteMany(REACTIONS, [
      { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
      { field: 'resourceId', operator: '=', value: row.id },
    ])
  } catch (_error) {
    // Reactions table is optional when `@molecule/api-resource-reaction` is not installed.
  }
  await deleteById(ARTICLES, row.id)
  await removeArticleSearch(row.id)
  return { status: 'ok', article: true }
}

/**
 * Favorite or unfavorite an article for a user (idempotent both ways).
 *
 * @param slug - The article slug.
 * @param userId - The user.
 * @param favorite - True to favorite, false to remove the favorite.
 * @returns The article after the change, or null when there is no such article.
 */
export async function setFavorite(
  slug: string,
  userId: string,
  favorite: boolean,
): Promise<Article | null> {
  const row = await findArticleRow(slug)
  if (!row) return null
  if (row.status === 'draft') return null
  const { addReaction, removeReaction } = await import('@molecule/api-resource-reaction')
  if (favorite) await addReaction(ARTICLE_RESOURCE_TYPE, row.id, userId, FAVORITE_REACTION)
  else await removeReaction(ARTICLE_RESOURCE_TYPE, row.id, userId, FAVORITE_REACTION)
  const [article] = await hydrateArticles([row], userId)
  return article
}

/**
 * Every tag in use, most-used first (ties alphabetical).
 *
 * This is the list a `GET /tags` endpoint returns, in the shape RealWorld's
 * `GET /api/tags` asks for: **all** of the tags in use, however many the
 * database holds. Use it for that endpoint — `popularTags` is the top-N
 * leaderboard and its default of 20 silently drops every tag past the
 * twentieth.
 *
 * @returns Every tag in use, with its article count.
 */
export async function allTags(): Promise<TagCount[]> {
  return countTagRows()
}

/**
 * The `limit` most-used tags, most-used first (ties alphabetical).
 *
 * **This is a leaderboard, not "every tag".** The default is the top 20, so a
 * `GET /tags`-shaped endpoint that returns all tags in use (RealWorld's
 * `GET /api/tags`) must call `allTags` — or pass
 * `Number.POSITIVE_INFINITY` — or it silently drops every tag past the
 * twentieth once the database holds more than 20. Pass an explicit `limit`
 * when the caller really did ask for the N most-used, e.g. a sidebar of ten.
 *
 * @param limit - How many tags to return, most-used first (default 20; `Number.POSITIVE_INFINITY` for every tag).
 * @returns The tags with their article counts.
 */
export async function popularTags(limit = 20): Promise<TagCount[]> {
  return (await countTagRows()).slice(0, Math.max(1, limit))
}

/**
 * Tags in use with their article counts, most-used first (ties alphabetical).
 *
 * @returns Every tag in use.
 */
const countTagRows = async (): Promise<TagCount[]> => {
  const draftIds = new Set(
    await findAllArticleIds([{ field: 'status', operator: '=', value: 'draft' }]),
  )
  const counts = new Map<string, number>()
  // DataStore providers cap a single read. Count every page in a total order, so
  // the complete catalog and leaderboard counts never silently become a prefix.
  const pageSize = 1_000
  for (let offset = 0; ;) {
    const rows = await findMany<{ articleId: string; tag: string }>(ARTICLE_TAGS, {
      orderBy: [{ field: 'id', direction: 'asc' }],
      select: ['articleId', 'tag'],
      limit: pageSize,
      offset,
    })
    for (const row of rows) {
      if (draftIds.has(row.articleId)) continue
      counts.set(row.tag, (counts.get(row.tag) ?? 0) + 1)
    }
    if (rows.length < pageSize) break
    offset += rows.length
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag, n]) => ({ tag, count: n }))
}

const RESOURCE_ACCESS_POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')

type ResourceAccessCheck = (context: {
  resourceType: string
  resourceId: string
  action: 'read' | 'create' | 'moderate'
  viewerId?: string | null
}) => boolean | Promise<boolean>

/**
 * Parent-resource access policy for polymorphic attachments (such as
 * `@molecule/api-resource-comment`) targeting an article by ID or slug.
 *
 * - Missing articles are never accessible (`false`).
 * - `'create'` (e.g. posting a comment) is permitted only on published articles.
 * - `'moderate'` (e.g. deleting guest or unwanted comments) is permitted only for the article's author.
 * - `'read'` is permitted on published articles for any viewer, and on drafts only for their author.
 *
 * @param context - Resource access request context.
 * @param context.resourceId - Article UUID or slug.
 * @param context.action - `'read'`, `'create'`, or `'moderate'`.
 * @param context.viewerId - Signed-in viewer ID, or `null`/`undefined` for anonymous callers.
 * @returns `true` when the viewer may perform `action` on the article's attachments.
 */
export async function checkArticleResourceAccess(context: {
  resourceType?: string
  resourceId: string
  action: 'read' | 'create' | 'moderate'
  viewerId?: string | null
}): Promise<boolean> {
  const byId = UUID.test(context.resourceId)
    ? await findById<ArticleRow>(ARTICLES, context.resourceId)
    : null
  const row = byId ?? (await findArticleRow(context.resourceId))
  if (!row) return false
  if (context.action === 'create') {
    return row.status !== 'draft'
  }
  if (context.action === 'moderate') {
    return Boolean(context.viewerId) && row.authorId === context.viewerId
  }
  return row.status !== 'draft' || (Boolean(context.viewerId) && row.authorId === context.viewerId)
}

/**
 * Registers {@link checkArticleResourceAccess} under `'article'` and `'articles'` in
 * the shared process-wide resource access policy registry read by polymorphic resource
 * packages such as `@molecule/api-resource-comment`. Existing custom policies are kept
 * unless `force` is `true`.
 *
 * @param force - When `true`, replaces any existing policy registered for `'article'` / `'articles'`.
 */
export function registerArticleResourceAccess(force = false): void {
  const holder = globalThis as typeof globalThis & {
    [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, ResourceAccessCheck>
  }
  holder[RESOURCE_ACCESS_POLICIES_KEY] ??= new Map<string, ResourceAccessCheck>()
  for (const key of [ARTICLE_RESOURCE_TYPE, 'articles']) {
    if (force || !holder[RESOURCE_ACCESS_POLICIES_KEY].has(key)) {
      holder[RESOURCE_ACCESS_POLICIES_KEY].set(key, checkArticleResourceAccess)
    }
  }
}

registerArticleResourceAccess()
