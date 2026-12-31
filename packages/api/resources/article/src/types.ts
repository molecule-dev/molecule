/**
 * Article resource type definitions.
 *
 * @module
 */

/**
 * Publication state of an article.
 * - `'published'` (default on create): visible to all readers and listed in public feeds and tags;
 *   non-author `PUT`/`DELETE` returns `403`.
 * - `'draft'`: private to its author (`viewerId === authorId`); non-author `GET`/`PUT`/`DELETE`
 *   returns `404` (never `403`, preventing a draft-slug oracle).
 */
export type ArticleStatus = 'draft' | 'published'

/**
 * Filter for article publication state in {@link ListArticlesOptions}.
 * `'all'` returns drafts and published articles for the signed-in author only.
 */
export type ArticleStatusFilter = ArticleStatus | 'all'

/**
 * An article row as stored. `tagList` is a JSON array of tag names, in the order they were
 * given, and it is what every article response returns. The `article_tags` table holds the same
 * tags one row each, for the tag filter and the tag lists. `createArticle` and `updateArticle`
 * write both, so an app that goes through this package never keeps them in step itself.
 */
export interface ArticleRow {
  /** Unique article identifier. */
  id: string
  /** URL slug, unique across articles. */
  slug: string
  /** Title. */
  title: string
  /** Short summary shown in lists. */
  description: string
  /** Full body (markdown or plain text; the app decides how to render it). */
  body: string
  /** Tag names, JSON-encoded. */
  tagList: string
  /** The user who wrote it. */
  authorId: string
  /** Publication state (`'published'` by default on legacy rows). */
  status?: ArticleStatus
  /** When it was published (ISO 8601), or `null` for drafts. */
  publishedAt?: string | null
  /** Optional custom JSON metadata (e.g. `{ coverImageUrl }` or domain fields). */
  metadata?: string
  /** When it was created (ISO 8601, millisecond precision). */
  createdAt: string
  /** When it was last updated (ISO 8601). */
  updatedAt: string
}

/** Public display profile attached to an article when `@molecule/api-resource-user` is loaded. */
export interface ArticleAuthor {
  /** The user's canonical id. */
  id: string
  /** The public username, when set. */
  username: string | null
  /** The public display name, when set. */
  name: string | null
  /** The public biography, when set. */
  bio: string | null
  /** The public avatar URL, when set. */
  avatar: string | null
}

/**
 * An article as the service and HTTP endpoints return it.
 *
 * `tagList` is already decoded as `string[]` in submission order (not raw JSON),
 * `publishedAt` is nullable (`string | null`, `null` while in draft), `author`
 * is optional and nullable (`ArticleAuthor | null | undefined`, hydrated when
 * `@molecule/api-resource-user` is loaded), and `status` is `'draft' | 'published'`.
 */
export interface Article {
  /** Unique article identifier. */
  id: string
  /** URL slug, unique across articles. */
  slug: string
  /** Title. */
  title: string
  /** Short summary shown in lists. */
  description: string
  /** Full body. */
  body: string
  /** Tag names, trimmed, exact-deduplicated, and case-preserved in submission order. */
  tagList: string[]
  /** The user who wrote it. */
  authorId: string
  /** Hydrated public author profile when `@molecule/api-resource-user` is loaded. */
  author?: ArticleAuthor | null
  /** Publication state (`'draft'` or `'published'`). */
  status: ArticleStatus
  /** When it was published (ISO 8601), or `null` while in draft. */
  publishedAt: string | null
  /** Optional custom JSON metadata when set (e.g. `{ coverImageUrl }`). */
  metadata?: Record<string, unknown>
  /** When it was created (ISO 8601). */
  createdAt: string
  /** When it was last updated (ISO 8601). */
  updatedAt: string
  /** How many users favorited it. */
  favoritesCount: number
  /** Whether the viewing user favorited it (`false` with no viewer). */
  favorited: boolean
}

/**
 * Input for creating an article.
 */
export interface CreateArticleInput {
  /** Title (the slug is derived from it). */
  title: string
  /** Short summary. */
  description?: string
  /** Full body. */
  body: string
  /**
   * Tag names. Stored trimmed, deduplicated by exact match, and case-preserved
   * in first-seen order (no case-folding; `'React'` and `'react'` stay distinct).
   * Direct `createArticle()` calls strip blank entries without count or length
   * caps; HTTP `createArticleSchema` rejects blank entries and enforces
   * `ARTICLE_LIMITS` (`tagMaxCount: 20`, `tagMaxLength: 50`) unless overridden.
   */
  tagList?: string[]
  /** Publication state (`'published'` when omitted). */
  status?: ArticleStatus
  /** Optional custom JSON metadata (e.g. `{ coverImageUrl }`, max 16 KB serialized). */
  metadata?: Record<string, unknown>
}

/**
 * Input for updating an article.
 *
 * `preserveSlug` controls whether a title edit keeps the current `slug`
 * (`'published'` is the default on HTTP `PUT /articles/:slug`, keeping published
 * permalinks stable while still re-slugging unpublished drafts; direct
 * `updateArticle()` defaults to regenerating the slug unless `preserveSlug` is
 * `true` or `'published'`).
 */
export interface UpdateArticleInput {
  /** New title. */
  title?: string
  /** New summary. */
  description?: string
  /** New body. */
  body?: string
  /**
   * New tag names (replaces the old ones). Stored trimmed, deduplicated by exact
   * match, and case-preserved in first-seen order (no case-folding). Direct
   * `updateArticle()` calls strip blank entries without count or length caps;
   * HTTP `updateArticleSchema` rejects blank entries and enforces
   * `ARTICLE_LIMITS` (`tagMaxCount: 20`, `tagMaxLength: 50`) unless overridden.
   */
  tagList?: string[]
  /** New publication state (`'draft'` or `'published'`). */
  status?: ArticleStatus
  /**
   * Controls whether a title edit keeps the current `slug`:
   * - `true`: always keep the existing slug.
   * - `'published'`: keep the existing slug once the article has been published
   *   (`status === 'published'` or `publishedAt !== null`), while still updating
   *   slugs on unpublished drafts.
   * - `false` / omitted: regenerate the slug from the new title.
   */
  preserveSlug?: boolean | 'published'
  /** Optional custom JSON metadata replacement (max 16 KB serialized). */
  metadata?: Record<string, unknown>
}

/**
 * Filters and paging for {@link listArticles}.
 */
export interface ListArticlesOptions {
  /** Only articles with this exact tag (case-preserved match against stored `tagList`). */
  tag?: string
  /** Only articles by this author id. */
  authorId?: string
  /** Only articles this user id favorited. */
  favoritedBy?: string
  /**
   * Publication state filter (default `'published'`).
   * `'draft'` and `'all'` only expose drafts belonging to `viewerId`. On `GET /articles`,
   * unauthenticated `status=draft` or `status=all` returns `401`, and requesting another
   * author's drafts returns `403`.
   */
  status?: ArticleStatusFilter
  /** Case-insensitive search query across title, description, body, and tags. */
  q?: string
  /** Page size (default 20, at most 100). */
  limit?: number
  /** Rows to skip. */
  offset?: number
  /** The viewing user, for `favorited` and viewing own drafts; null or omitted means an anonymous reader. */
  viewerId?: string | null
  /**
   * When `true` and `favoritedBy` is supplied, throws {@link ArticleFeatureUnavailableError}
   * if the `reactions` table is missing instead of returning an empty page.
   */
  requireFavoritesStorage?: boolean
}

/**
 * Public HTTP query parameter DTO for `GET /articles`.
 *
 * Exposes the non-nullable client filter and pagination fields (`tag`,
 * `authorId`, `favoritedBy`, `status`, `q`, `limit`, `offset`) without
 * `viewerId`. Use {@link ListArticlesOptions} for server-side calls to
 * {@link listArticles}, which also accepts the authenticated session's
 * `viewerId`.
 */
export type ArticleListQuery = Omit<ListArticlesOptions, 'viewerId' | 'requireFavoritesStorage'>

/**
 * Paginated article list envelope (`{ data, total, limit, offset }`) returned by
 * `listArticles()`, `getFeed()`, `GET /articles`, and `GET /articles/feed`.
 */
export interface PaginatedArticles {
  /** The articles on this page, newest first (`Article[]`). */
  data: Article[]
  /** Total articles matching the filters across all pages. */
  total: number
  /** Page size used (default `20`, max `100`). */
  limit: number
  /** Rows skipped (default `0`). */
  offset: number
}

/**
 * A tag and how many articles carry it.
 */
export interface TagCount {
  /** Tag name. */
  tag: string
  /** Articles with this tag. */
  count: number
}
