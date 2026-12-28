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

import { AsyncLocalStorage } from 'node:async_hooks'

import { z } from 'zod'

import type { DatabaseTransaction, OrderBy, WhereCondition } from '@molecule/api-database'
import {
  count,
  create as dbCreate,
  deleteById,
  deleteMany,
  findById,
  findMany,
  findOne,
  getActiveTransaction,
  getPool,
  hasPool,
  updateById,
  updateMany,
  withTransaction,
} from '@molecule/api-database'
import type * as ApiReaction from '@molecule/api-resource-reaction'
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

const ARTICLE_RESOURCE_TYPES = [ARTICLE_RESOURCE_TYPE, 'articles'] as const

/** The reaction type a favorite is stored as. */
export const FAVORITE_REACTION = 'favorite'

const FEATURE_UNAVAILABLE_SYMBOL = Symbol.for('@molecule/api-resource-article/feature-unavailable')

/**
 * Thrown when an explicitly enabled optional article feature (`follows` feed or
 * `reactions` favorites) is missing its optional peer package or database table.
 */
export class ArticleFeatureUnavailableError extends Error {
  /** Brand symbol for cross-realm / mock-safe feature-unavailable detection. */
  readonly [FEATURE_UNAVAILABLE_SYMBOL] = true
  /** HTTP status code returned when an explicitly enabled feature is unavailable. */
  readonly statusCode = 503
  /** Stable i18n error key. */
  readonly errorKey = 'article.error.featureUnavailable'
  /** The optional feature that is unavailable (`'follows'` or `'reactions'`). */
  readonly feature: 'follows' | 'reactions'

  /**
   * Creates an error for an unavailable optional article feature.
   *
   * @param feature - Optional feature name (`'follows'` or `'reactions'`).
   * @param message - Actionable diagnostic message.
   */
  constructor(feature: 'follows' | 'reactions', message: string) {
    super(message)
    this.name = 'ArticleFeatureUnavailableError'
    this.feature = feature
  }
}

const SQLITE_SCHEMAS = new Set(['main', 'temp'])
const PG_SCHEMAS = new Set(['public'])
const TX_SAVEPOINT_QUEUE_KEY = Symbol.for('@molecule/api-resource/tx-savepoint-queue')
const TX_SAVEPOINT_SEQ_KEY = Symbol.for('@molecule/api-resource/tx-savepoint-seq')
const TX_MUTATION_QUEUE_KEY = Symbol.for('@molecule/api-resource/tx-mutation-queue')
const TX_MUTATION_HELD_KEY = Symbol.for('@molecule/api-resource/tx-mutation-held-v2')
const POOL_DIALECT_KEY = Symbol.for('@molecule/api-resource/pool-dialect')

type SqlDialect = 'sqlite' | 'postgresql' | 'mysql' | 'unknown'

/** Shared per-pool/transaction WeakMap caching the detected SQL dialect. */
function getDialectCache(): WeakMap<object, SqlDialect> {
  const holder = globalThis as typeof globalThis & {
    [POOL_DIALECT_KEY]?: WeakMap<object, SqlDialect>
  }
  holder[POOL_DIALECT_KEY] ??= new WeakMap<object, SqlDialect>()
  return holder[POOL_DIALECT_KEY]
}

/**
 * Detects the active SQL dialect using a pure read-only ANSI SQL expression that
 * never accesses tables or dialect-specific functions and never fails on SQLite,
 * PostgreSQL/PGlite, or MySQL. Returns `'unknown'` for synthetic mock transactions.
 */
async function detectTxDialect(tx: DatabaseTransaction): Promise<SqlDialect> {
  const cache = getDialectCache()
  const poolKey = hasPool() ? getPool() : null
  if (poolKey) {
    const cached = cache.get(poolKey)
    if (cached) return cached
  }
  const txCached = cache.get(tx)
  if (txCached) return txCached

  const result = await tx.query<{ is_bool?: unknown; div_val?: unknown }>(
    'SELECT (1 = 1) AS is_bool, (1 / 2) AS div_val',
  )
  const row = result.rows?.[0]
  let dialect: SqlDialect = 'unknown'
  if (row) {
    if (typeof row.is_bool === 'boolean') {
      dialect = 'postgresql'
    } else if (row.is_bool !== undefined && row.div_val !== undefined) {
      dialect = Number(row.div_val) === 0 ? 'sqlite' : 'mysql'
    }
  }
  cache.set(tx, dialect)
  if (poolKey && dialect !== 'unknown') {
    cache.set(poolKey, dialect)
  }
  return dialect
}

/**
 * Checks whether `tableName` exists in the active SQL transaction using a pure
 * read-only catalog query (no failing SQL, no `SAVEPOINT`, no `ROLLBACK TO SAVEPOINT`
 * that could revert concurrent sibling writes on the same transaction).
 */
async function isTablePresentInTx(
  tx: DatabaseTransaction,
  dialect: Exclude<SqlDialect, 'unknown'>,
  tableName: string,
): Promise<boolean> {
  if (dialect === 'sqlite') {
    const res = await tx.query<{ ok?: unknown }>(
      `SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND lower(name) = lower(?)
       UNION ALL
       SELECT 1 AS ok FROM sqlite_temp_master WHERE type IN ('table', 'view') AND lower(name) = lower(?)
       LIMIT 1`,
      [tableName, tableName],
    )
    return (res.rows?.length ?? 0) > 0
  }
  if (dialect === 'postgresql') {
    const res = await tx.query<{ ok?: unknown }>(
      `SELECT 1 AS ok
       FROM pg_catalog.pg_class c
       WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
         AND pg_catalog.pg_table_is_visible(c.oid)
         AND c.relname = $1
       LIMIT 1`,
      [tableName],
    )
    return (res.rows?.length ?? 0) > 0
  }
  const res = await tx.query<{ ok?: unknown }>(
    `SELECT 1 AS ok
     FROM information_schema.tables
     WHERE table_schema = DATABASE()
       AND LOWER(table_name) = LOWER(?)
     LIMIT 1`,
    [tableName],
  )
  return (res.rows?.length ?? 0) > 0
}

/** Returns a globally unique savepoint sequence number across resource packages. */
function nextSavepointSeq(): number {
  const holder = globalThis as typeof globalThis & { [TX_SAVEPOINT_SEQ_KEY]?: number }
  holder[TX_SAVEPOINT_SEQ_KEY] = (holder[TX_SAVEPOINT_SEQ_KEY] ?? 0) + 1
  return holder[TX_SAVEPOINT_SEQ_KEY]
}

/**
 * Serializes savepoint-wrapped optional-table steps sharing the same active transaction
 * (used only for synthetic mock transactions whose SQL dialect cannot be catalog-probed).
 */
function withSerializedTxSavepoint<T>(tx: object, fn: () => Promise<T>): Promise<T> {
  const holder = globalThis as typeof globalThis & {
    [TX_SAVEPOINT_QUEUE_KEY]?: WeakMap<object, Promise<void>>
  }
  holder[TX_SAVEPOINT_QUEUE_KEY] ??= new WeakMap<object, Promise<void>>()
  const queues = holder[TX_SAVEPOINT_QUEUE_KEY]
  const previous = queues.get(tx) ?? Promise.resolve()
  const run = previous.then(fn, fn)
  const tail = run.then(
    () => undefined,
    (_error) => {
      // Caller observes the rejection via `run`; keep the queue tail resolved for subsequent steps.
      return undefined
    },
  )
  queues.set(tx, tail)
  return run
}

/** Parses one SQL identifier token (quoted or unquoted) starting at `pos`. */
function readSqlIdentToken(input: string, pos: number): { value: string; nextPos: number } | null {
  if (pos >= input.length) return null
  const ch = input[pos]
  if (ch === '"' || ch === '`' || ch === "'") {
    let i = pos + 1
    let value = ''
    while (i < input.length) {
      if (input[i] === ch) {
        if (input[i + 1] === ch) {
          value += ch
          i += 2
          continue
        }
        return value.length > 0 ? { value, nextPos: i + 1 } : null
      }
      value += input[i]
      i += 1
    }
    return null
  }
  if (ch === '[') {
    const end = input.indexOf(']', pos + 1)
    if (end <= pos + 1) return null
    return { value: input.slice(pos + 1, end), nextPos: end + 1 }
  }
  let i = pos
  while (i < input.length && !/[\s."'`[\],;()]/.test(input[i]!)) {
    i += 1
  }
  if (i === pos) return null
  return { value: input.slice(pos, i), nextPos: i }
}

/**
 * Parses a complete SQL table identifier expression (1 or 2 `.`-separated segments),
 * returning `null` if any trailing unparsed characters remain. Preserves exact case when
 * `preserveCase` is `true` (PostgreSQL already folds unquoted identifiers before formatting
 * errors, so uppercase letters indicate a distinct quoted identifier such as `"Comments"`).
 */
function parseSqlTableIdentifier(
  raw: string,
  allowedSchemas: ReadonlySet<string> | 'any',
  options?: {
    allowSingleQuotedCompound?: boolean
    allowDoubleQuotedCompound?: boolean
    preserveCase?: boolean
  },
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalize = (value: string): string => (options?.preserveCase ? value : value.toLowerCase())

  if (
    options?.allowSingleQuotedCompound &&
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'")
  ) {
    const inner = trimmed.slice(1, -1).replace(/''/g, "'")
    if (!inner || /[\s,;()]/.test(inner)) return null
    const dot = inner.indexOf('.')
    if (dot === -1) return normalize(inner)
    if (inner.indexOf('.', dot + 1) !== -1) return null
    const schema = normalize(inner.slice(0, dot))
    const table = normalize(inner.slice(dot + 1))
    if (!schema || !table) return null
    return allowedSchemas === 'any' || allowedSchemas.has(schema) ? table : `${schema}.${table}`
  }

  const first = readSqlIdentToken(trimmed, 0)
  if (!first) return null
  if (first.nextPos === trimmed.length) {
    if (options?.allowDoubleQuotedCompound && trimmed.startsWith('"')) {
      const dot = first.value.indexOf('.')
      if (dot !== -1 && first.value.indexOf('.', dot + 1) === -1) {
        const schema = normalize(first.value.slice(0, dot))
        const table = normalize(first.value.slice(dot + 1))
        if (schema && table && (allowedSchemas === 'any' || allowedSchemas.has(schema))) {
          return table
        }
      }
    }
    return normalize(first.value)
  }
  if (trimmed[first.nextPos] !== '.') return null
  const second = readSqlIdentToken(trimmed, first.nextPos + 1)
  if (!second || second.nextPos !== trimmed.length) return null
  const schema = normalize(first.value)
  const table = normalize(second.value)
  return allowedSchemas === 'any' || allowedSchemas.has(schema) ? table : `${schema}.${table}`
}

/**
 * Extracts the exact missing table name reported by SQLite, PostgreSQL, or MySQL,
 * stripping any trailing SQL statement context (such as `in: ...` query suffixes) so
 * a trigger failing on another missing table (e.g. `audit_log`, `main.comments-audit`,
 * or case-sensitive PostgreSQL `"Comments"`) never falsely matches `comments`.
 */
function extractMissingTableName(message: string): { name: string; caseSensitive: boolean } | null {
  const beforeSql = (message.split(/\s+(?:\u2014|--)\s+in:\s+/i)[0] ?? message).trim()

  const sqliteMatch = /\bno such table:\s*(.+?)\s*$/i.exec(beforeSql)
  if (sqliteMatch?.[1]) {
    const name = parseSqlTableIdentifier(sqliteMatch[1], SQLITE_SCHEMAS)
    return name ? { name, caseSensitive: false } : null
  }

  const pgMatch = /\brelation\s+(.+?)\s+does not exist\b/i.exec(beforeSql)
  if (pgMatch?.[1]) {
    const name = parseSqlTableIdentifier(pgMatch[1], PG_SCHEMAS, {
      allowDoubleQuotedCompound: true,
      preserveCase: true,
    })
    return name ? { name, caseSensitive: true } : null
  }

  const mysqlMatch = /\btable\s+(.+?)\s+doesn't exist\b/i.exec(beforeSql)
  if (mysqlMatch?.[1]) {
    const name = parseSqlTableIdentifier(mysqlMatch[1], 'any', { allowSingleQuotedCompound: true })
    return name ? { name, caseSensitive: false } : null
  }

  return null
}

/** Checks whether a database error specifically reports that `tableName` itself does not exist. */
function isMissingTableError(error: unknown, tableName: string): boolean {
  const lowerTarget = tableName.toLowerCase()
  const checked = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !checked.has(current)) {
    checked.add(current)
    const err = current as { message?: unknown; cause?: unknown }
    if (typeof err.message === 'string') {
      const missing = extractMissingTableName(err.message)
      if (missing !== null) {
        return missing.caseSensitive ? missing.name === tableName : missing.name === lowerTarget
      }
    }
    current = err.cause
  }
  return false
}

/**
 * Executes a database step against an optional table (`comments`, `reactions`, `follows`, `users`).
 * Inside an active SQL transaction on SQLite, PostgreSQL/PGlite, or MySQL, checks table
 * presence via a pure read-only catalog query so absent optional tables never trigger a
 * failing SQL statement or `ROLLBACK TO SAVEPOINT` (preventing both PostgreSQL `25P02`
 * aborts and rollback of concurrent sibling writes sharing the same transaction).
 * Falls back to serialized `SAVEPOINT` recovery only for synthetic mock transactions.
 */
async function runOptionalTableStep<T>(
  tableName: string,
  fn: () => Promise<T>,
): Promise<{ executed: true; value: T } | { executed: false }> {
  const tx = getActiveTransaction()
  if (!tx || typeof tx.query !== 'function') {
    try {
      return { executed: true, value: await fn() }
    } catch (error) {
      if (isMissingTableError(error, tableName)) {
        return { executed: false }
      }
      throw error
    }
  }

  const dialect = await detectTxDialect(tx)
  if (dialect !== 'unknown') {
    if (!(await isTablePresentInTx(tx, dialect, tableName))) {
      return { executed: false }
    }
    return { executed: true, value: await fn() }
  }

  return withSerializedTxSavepoint(tx, async () => {
    const safeTable = tableName.replace(/[^a-z0-9_]/gi, '_')
    const sp = `mol_opt_${safeTable}_${nextSavepointSeq()}`
    await tx.query(`SAVEPOINT ${sp}`)
    let value: T
    try {
      value = await fn()
    } catch (error) {
      // Recover the savepoint before checking error class. If ROLLBACK TO SAVEPOINT or
      // RELEASE SAVEPOINT fails, propagate that recovery error instead of treating the
      // table as optionally absent.
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`)
      await tx.query(`RELEASE SAVEPOINT ${sp}`)
      if (isMissingTableError(error, tableName)) {
        return { executed: false }
      }
      throw error
    }
    await tx.query(`RELEASE SAVEPOINT ${sp}`)
    return { executed: true, value }
  })
}

/** Checks whether a dynamic import or resolution error indicates a missing optional package. */
function isMissingModuleError(error: unknown, packageName: string): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  if (err.code === 'ERR_MODULE_NOT_FOUND' || err.code === 'MODULE_NOT_FOUND') {
    return typeof err.message !== 'string' || err.message.includes(packageName)
  }
  return false
}

const OPTIONAL_FEATURE_PACKAGES = {
  follows: '@molecule/api-resource-follow',
  reactions: '@molecule/api-resource-reaction',
} as const

/**
 * Verifies synchronously that the optional peer package for `feature` is resolvable.
 * Throws {@link ArticleFeatureUnavailableError} when it is not installed.
 *
 * @param feature - Optional feature name (`'follows'` or `'reactions'`).
 * @param resolvePackage - Optional module resolver override (defaults to `import.meta.resolve`).
 */
export function assertArticleFeaturePackage(
  feature: 'follows' | 'reactions',
  resolvePackage: (specifier: string) => string = (specifier) => import.meta.resolve(specifier),
): void {
  const pkg = OPTIONAL_FEATURE_PACKAGES[feature]
  try {
    resolvePackage(pkg)
  } catch (_error) {
    throw new ArticleFeatureUnavailableError(
      feature,
      `Article ${feature} feature requires '${pkg}' to be installed`,
    )
  }
}

/**
 * Verifies that explicitly enabled optional article features have both their
 * optional peer package installed and their backing storage table present.
 * Call at async server startup (after migrations) to fail fast on misconfiguration.
 *
 * @param features - Optional features to verify (`follows` and/or `reactions`).
 */
export async function verifyArticleFeatureAvailability(features: {
  follows?: boolean
  reactions?: boolean
}): Promise<void> {
  if (features.follows) {
    assertArticleFeaturePackage('follows')
    try {
      await findMany<{ targetId: string }>(FOLLOWS, { select: ['targetId'], limit: 1 })
    } catch (error) {
      if (isMissingTableError(error, FOLLOWS)) {
        throw new ArticleFeatureUnavailableError(
          'follows',
          `Article feed requires the '${FOLLOWS}' table from '@molecule/api-resource-follow'`,
        )
      }
      throw error
    }
  }
  if (features.reactions) {
    assertArticleFeaturePackage('reactions')
    try {
      await findMany<{ resourceId: string }>(REACTIONS, { select: ['resourceId'], limit: 1 })
    } catch (error) {
      if (isMissingTableError(error, REACTIONS)) {
        throw new ArticleFeatureUnavailableError(
          'reactions',
          `Article favorites require the '${REACTIONS}' table from '@molecule/api-resource-reaction'`,
        )
      }
      throw error
    }
  }
}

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
      if (row != null && row.id !== excludeId) return true
      if (UUID.test(slug)) {
        const byId = await findById<{ id: string }>(ARTICLES, slug)
        if (byId != null && byId.id !== excludeId) return true
      }
      return false
    },
    { fallback: 'article' },
  )
}

/**
 * Returns `true` when `row.slug` is a distinct legacy comment resourceId owned solely by `row`
 * (including UUID-shaped slugs when no other article has `id === row.slug`).
 */
async function shouldMatchArticleSlugForComments(row: {
  id: string
  slug: string
}): Promise<boolean> {
  if (!row.slug || row.slug === row.id) return false
  if (!UUID.test(row.slug)) return true
  const existingById = await findById<{ id: string }>(ARTICLES, row.slug)
  return !existingById || existingById.id === row.id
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
  const favStep = await runOptionalTableStep(REACTIONS, () =>
    findMany<{ resourceId: string; userId: string }>(REACTIONS, {
      where: [
        { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
        { field: 'type', operator: '=', value: FAVORITE_REACTION },
        { field: 'resourceId', operator: 'in', value: rows.map((r) => r.id) },
      ],
      select: ['resourceId', 'userId'],
    }),
  )
  const favorites = favStep.executed ? favStep.value : []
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
    const profileStep = await runOptionalTableStep('users', () =>
      profilesLoader(rows.map((row) => row.authorId)),
    )
    if (profileStep.executed) {
      profiles = profileStep.value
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
    const favStep = await runOptionalTableStep(REACTIONS, () =>
      findMany<{ resourceId: string }>(REACTIONS, {
        where: [
          { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
          { field: 'type', operator: '=', value: FAVORITE_REACTION },
          { field: 'userId', operator: '=', value: options.favoritedBy },
        ],
        select: ['resourceId'],
      }),
    )
    if (!favStep.executed && options.requireFavoritesStorage) {
      throw new ArticleFeatureUnavailableError(
        'reactions',
        `Article favorites filter requires the '${REACTIONS}' table from '@molecule/api-resource-reaction'`,
      )
    }
    const rows = favStep.executed ? favStep.value : []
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
  options: { limit?: number; offset?: number; requireStorage?: boolean } = {},
): Promise<PaginatedArticles> {
  const { limit, offset } = pageOf(options)
  const followsStep = await runOptionalTableStep(FOLLOWS, () =>
    findMany<{ targetId: string }>(FOLLOWS, {
      where: [
        { field: 'followerId', operator: '=', value: userId },
        { field: 'targetType', operator: '=', value: 'user' },
      ],
      select: ['targetId'],
    }),
  )
  if (!followsStep.executed) {
    if (options.requireStorage) {
      throw new ArticleFeatureUnavailableError(
        'follows',
        `Article feed requires the '${FOLLOWS}' table from '@molecule/api-resource-follow'`,
      )
    }
    return { data: [], total: 0, limit, offset }
  }
  const follows = followsStep.value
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

/** Shared per-transaction WeakMap serializing concurrent article and comment mutations on one shared transaction. */
function getTxMutationQueueMap(): WeakMap<object, Promise<unknown>> {
  const holder = globalThis as typeof globalThis & {
    [TX_MUTATION_QUEUE_KEY]?: WeakMap<object, Promise<unknown>>
  }
  holder[TX_MUTATION_QUEUE_KEY] ??= new WeakMap<object, Promise<unknown>>()
  return holder[TX_MUTATION_QUEUE_KEY]
}

interface TxLockFrame {
  active: boolean
  tail: Promise<void>
  nestedCount: number
  parent?: TxLockFrame
}

/** Shared AsyncLocalStorage tracking revocable transaction mutation lock frames per async chain. */
function getTxMutationHeldAls(): AsyncLocalStorage<ReadonlyMap<object, TxLockFrame>> {
  const holder = globalThis as typeof globalThis & {
    [TX_MUTATION_HELD_KEY]?: AsyncLocalStorage<ReadonlyMap<object, TxLockFrame>>
  }
  holder[TX_MUTATION_HELD_KEY] ??= new AsyncLocalStorage<ReadonlyMap<object, TxLockFrame>>()
  return holder[TX_MUTATION_HELD_KEY]
}

/** Awaits `frame.tail` repeatedly until no new nested mutations attach during the drain. */
async function drainTailUntilStable(frame: TxLockFrame): Promise<void> {
  let drainedTail: Promise<void>
  do {
    drainedTail = frame.tail
    await drainedTail
  } while (frame.tail !== drainedTail)
}

/**
 * Serializes concurrent article and comment mutations sharing one active transaction object
 * using a revocable recursive-lock tree:
 *
 * - Top-level concurrent calls serialize on `queues.get(tx)`.
 * - Re-entrant nested calls within an active lock frame serialize one-at-a-time on the
 *   enclosing frame's `tail` (so nested `Promise.all` siblings cannot race, while nested
 *   calls never deadlock against their enclosing owner).
 * - When an owner completes, its frame is revoked (`active = false`) and awaited (`tail`)
 *   before releasing the outer gate, so deferred/escaped callbacks scheduled inside a policy
 *   cannot bypass top-level serialization after the owner returns.
 */
async function runSerializedMutationInTx<T>(tx: object, fn: () => Promise<T>): Promise<T> {
  const als = getTxMutationHeldAls()
  const held = als.getStore()
  let activeParent = held?.get(tx)
  while (activeParent && !activeParent.active) {
    activeParent = activeParent.parent
  }
  const isNested = Boolean(activeParent)

  const queues = getTxMutationQueueMap()
  const previous = isNested ? activeParent!.tail : (queues.get(tx) ?? Promise.resolve())
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const nextTail = previous.then(() => gate)
  if (isNested) {
    activeParent!.tail = nextTail
    activeParent!.nestedCount += 1
  } else {
    queues.set(tx, nextTail)
  }

  await previous
  const myFrame: TxLockFrame = {
    active: true,
    tail: Promise.resolve(),
    nestedCount: 0,
    parent: activeParent,
  }
  const nextHeld = new Map(held)
  nextHeld.set(tx, myFrame)
  try {
    return await als.run(nextHeld, fn)
  } finally {
    myFrame.active = false
    await drainTailUntilStable(myFrame)
    release()
    if (!isNested && queues.get(tx) === nextTail) {
      queues.delete(tx)
    }
  }
}

/**
 * Resolves the active managed and standalone-plural comment modes for `initialRow` in a
 * bounded settle loop: if a custom `resolveResourceId` callback triggers nested re-entrant
 * mutations (such as renaming `initialRow.slug -> intermediate` and then returning `null`
 * for the stale input slug), drains `frame.tail` until stable, re-reads `articles` by
 * `initialRow.id`, and re-evaluates the modes on the fresh row until no nested mutations
 * occur before closing `frame.active = false` ahead of DB writes.
 */
async function settleArticleCommentModes(
  initialRow: ArticleRow,
  userId: string,
  shouldEvaluate: (row: ArticleRow) => boolean,
): Promise<
  | { status: 'not_found' }
  | { status: 'forbidden' }
  | {
      status: 'ok'
      row: ArticleRow
      managedTypes: string[]
      slugMode: ArticleSlugCommentMode
      standalonePluralMode: ArticleSlugCommentMode
    }
> {
  const tx = getActiveTransaction()
  const frame = tx ? getTxMutationHeldAls().getStore()?.get(tx) : undefined
  let row = initialRow
  let managedTypes = getManagedArticleCommentResourceTypes()
  let slugMode: ArticleSlugCommentMode = 'none'
  let standalonePluralMode: ArticleSlugCommentMode = 'none'

  const maxPasses = 64
  let settled = false
  for (let pass = 0; pass < maxPasses; pass += 1) {
    managedTypes = getManagedArticleCommentResourceTypes()
    const nestedBefore = frame?.nestedCount ?? 0
    if (shouldEvaluate(row)) {
      slugMode = await resolveArticleSlugCommentMode(row)
      standalonePluralMode = await resolveStandaloneColdPluralMode(row, managedTypes)
    } else {
      slugMode = 'none'
      standalonePluralMode = 'none'
    }

    if (frame) {
      await drainTailUntilStable(frame)
    }
    if ((frame?.nestedCount ?? 0) <= nestedBefore) {
      if (frame) frame.active = false
      settled = true
      break
    }

    const fresh = await findById<ArticleRow>(ARTICLES, row.id)
    if (!fresh) {
      if (frame) {
        frame.active = false
        await drainTailUntilStable(frame)
      }
      return { status: 'not_found' }
    }
    if (fresh.authorId !== userId) {
      if (frame) {
        frame.active = false
        await drainTailUntilStable(frame)
      }
      return fresh.status === 'draft' ? { status: 'not_found' } : { status: 'forbidden' }
    }
    row = fresh
  }

  if (!settled) {
    if (frame) {
      frame.active = false
      await drainTailUntilStable(frame)
    }
    throw new Error('Article comment mode did not settle after repeated nested mutations')
  }

  return { status: 'ok', row, managedTypes, slugMode, standalonePluralMode }
}

/**
 * Acquires a row-level lock on the target article slug inside an active multi-connection
 * SQL transaction (PostgreSQL/MySQL) so concurrent renames or deletes targeting the same
 * slug serialize and never act on a stale pre-rename slug.
 */
async function lockArticleRowForUpdate(slug: string): Promise<void> {
  const activeTx = getActiveTransaction()
  if (!activeTx || typeof activeTx.query !== 'function') return
  const dialect = await detectTxDialect(activeTx)
  if (dialect === 'postgresql') {
    await activeTx.query(`SELECT "id" FROM "${ARTICLES}" WHERE "slug" = $1 FOR UPDATE`, [slug])
  } else if (dialect === 'mysql') {
    await activeTx.query(`SELECT \`id\` FROM \`${ARTICLES}\` WHERE \`slug\` = ? FOR UPDATE`, [slug])
  }
}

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
  const tags = tagList !== undefined ? cleanTags(tagList) : null

  const executeUpdate = async (): Promise<AuthorChange<ArticleRow>> => {
    // Read, lock, resolve user-provided ID resolvers, drain any nested re-entrant mutations,
    // re-read if mutated, then compute the next slug, rekey comments, and update the article
    // inside one atomic transaction.
    await lockArticleRowForUpdate(slug)
    let row = await findArticleRow(slug)
    if (!row) return { status: 'not_found' }
    if (row.authorId !== userId) {
      // Do not leak private draft slug existence via a 403 oracle.
      return row.status === 'draft' ? { status: 'not_found' } : { status: 'forbidden' }
    }

    const settled = await settleArticleCommentModes(
      row,
      userId,
      (candidate) =>
        title !== undefined &&
        title !== candidate.title &&
        !(
          preserveSlug === true ||
          (preserveSlug === 'published' &&
            (candidate.status !== 'draft' || candidate.publishedAt !== null))
        ),
    )
    if (settled.status !== 'ok') return settled
    row = settled.row
    const { managedTypes, slugMode, standalonePluralMode } = settled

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
    if (tags) patch.tagList = JSON.stringify(tags)

    const slugChanged = typeof patch.slug === 'string' && patch.slug !== row.slug
    if (slugChanged && (await shouldMatchArticleSlugForComments(row))) {
      if (slugMode !== 'none') {
        // Re-key any slug-based comments before freeing the old slug so slug reuse can never
        // transfer comments to another article: canonical UUID mode migrates them to row.id,
        // while disabled/identity slug mode moves them to the renamed article's new slug.
        // Only a missing optional `comments` table is ignored (via read-only catalog checks on
        // real SQL transactions); any real failure propagates and aborts the rename.
        const nextResourceId = slugMode === 'uuid' ? row.id : (patch.slug as string)
        await rekeyArticleComments(
          [
            { field: 'resourceType', operator: 'in', value: managedTypes },
            { field: 'resourceId', operator: '=', value: row.slug },
          ],
          { resourceType: ARTICLE_RESOURCE_TYPE, resourceId: nextResourceId },
        )
      }
      if (standalonePluralMode !== 'none') {
        const aliases = (
          globalThis as typeof globalThis & { [RESOURCE_TYPE_ALIASES_KEY]?: Map<string, string> }
        )[RESOURCE_TYPE_ALIASES_KEY]
        const standalonePluralTypes = getTransitiveAliasedTypes(aliases, 'articles')
        const nextResourceId = standalonePluralMode === 'uuid' ? row.id : (patch.slug as string)
        await rekeyArticleComments(
          [
            standalonePluralTypes.length > 1
              ? { field: 'resourceType', operator: 'in', value: standalonePluralTypes }
              : { field: 'resourceType', operator: '=', value: 'articles' },
            { field: 'resourceId', operator: '=', value: row.slug },
          ],
          { resourceId: nextResourceId },
        )
      }
    }
    const result = await updateById<ArticleRow>(ARTICLES, row.id, patch)
    if (tags) await writeTags(row.id, tags)
    return { status: 'ok', article: (result.data ?? { ...row, ...patch }) as ArticleRow }
  }

  const activeTx = getActiveTransaction()
  const outcome = activeTx
    ? await runSerializedMutationInTx(activeTx, executeUpdate)
    : hasPool() && typeof getPool().transaction === 'function'
      ? await withTransaction(() => {
          const tx = getActiveTransaction()
          return tx ? runSerializedMutationInTx(tx, executeUpdate) : executeUpdate()
        })
      : await executeUpdate()
  if (outcome.status !== 'ok') return outcome

  await syncArticleSearch(outcome.article, tags ?? parseTags(outcome.article.tagList))
  const [article] = await hydrateArticles([outcome.article], userId)
  return { status: 'ok', article }
}

/**
 * Detaches any cross-resource descendant comments pointing into this article's
 * comment threads before deleting the article's comments, paginating every level
 * past the database single-read cap (10,000 rows) via keyset pagination so large
 * threads on legacy schemas can never cascade-delete another resource's comments.
 */
async function detachAndDeleteCommentsForTarget(
  targetTypes: string[],
  commentResourceIds: string[],
): Promise<void> {
  const ownedIds = new Set<string>(commentResourceIds)
  const ownedTypes = new Set<string>(targetTypes)

  const articleCommentIds: string[] = []
  const pageSize = 1_000
  let lastOwnedId: string | null = null
  for (;;) {
    const where: WhereCondition[] = [
      { field: 'resourceType', operator: 'in', value: targetTypes },
      { field: 'resourceId', operator: 'in', value: commentResourceIds },
      ...(lastOwnedId !== null
        ? [{ field: 'id', operator: '>' as const, value: lastOwnedId }]
        : []),
    ]
    const batch = await findMany<{ id: string }>('comments', {
      where,
      orderBy: [{ field: 'id', direction: 'asc' }],
      select: ['id'],
      limit: pageSize,
    })
    for (const item of batch) articleCommentIds.push(item.id)
    if (batch.length < pageSize) break
    lastOwnedId = batch[batch.length - 1]!.id
  }

  const frontier = [...articleCommentIds]
  const visited = new Set<string>(articleCommentIds)
  const childPageSize = 1_000
  while (frontier.length > 0) {
    const batch = frontier.splice(0, 100)
    let lastChildId: string | null = null
    for (;;) {
      const childWhere: WhereCondition[] = [
        { field: 'parentId', operator: 'in', value: batch },
        ...(lastChildId !== null
          ? [{ field: 'id', operator: '>' as const, value: lastChildId }]
          : []),
      ]
      const children = await findMany<{ id: string; resourceType: string; resourceId: string }>(
        'comments',
        {
          where: childWhere,
          orderBy: [{ field: 'id', direction: 'asc' }],
          select: ['id', 'resourceType', 'resourceId'],
          limit: childPageSize,
        },
      )
      for (const child of children) {
        if (visited.has(child.id)) continue
        visited.add(child.id)
        if (!ownedTypes.has(child.resourceType) || !ownedIds.has(child.resourceId)) {
          await updateById('comments', child.id, { parentId: null })
        } else {
          frontier.push(child.id)
        }
      }
      if (children.length < childPageSize) break
      lastChildId = children[children.length - 1]!.id
    }
  }

  await deleteMany('comments', [
    { field: 'resourceType', operator: 'in', value: targetTypes },
    { field: 'resourceId', operator: 'in', value: commentResourceIds },
  ])
}

/**
 * Detaches cross-resource descendants and deletes all article-owned comments for `row`,
 * keeping managed singular/aliased targets isolated from standalone cold-start plural rows.
 */
async function detachAndDeleteArticleComments(
  row: ArticleRow,
  managedTypes: string[],
  slugMode: ArticleSlugCommentMode,
  standalonePluralMode: ArticleSlugCommentMode,
): Promise<void> {
  const canMatchSlug =
    (slugMode !== 'none' || standalonePluralMode !== 'none') &&
    (await shouldMatchArticleSlugForComments(row))

  const managedIds = slugMode !== 'none' && canMatchSlug ? [row.id, row.slug] : [row.id]
  await detachAndDeleteCommentsForTarget(managedTypes, managedIds)

  if (standalonePluralMode !== 'none') {
    const aliases = (
      globalThis as typeof globalThis & { [RESOURCE_TYPE_ALIASES_KEY]?: Map<string, string> }
    )[RESOURCE_TYPE_ALIASES_KEY]
    const standalonePluralTypes = getTransitiveAliasedTypes(aliases, 'articles')
    const pluralIds = canMatchSlug ? [row.id, row.slug] : [row.id]
    await detachAndDeleteCommentsForTarget(standalonePluralTypes, pluralIds)
  }
}

/**
 * Delete an article and its tags, comments, and favorites. Only its author may.
 *
 * @param slug - The article slug.
 * @param userId - The requesting user.
 * @returns Whether it was deleted, or why not.
 */
export async function deleteArticle(slug: string, userId: string): Promise<AuthorChange<true>> {
  const executeDelete = async (): Promise<AuthorChange<string>> => {
    await lockArticleRowForUpdate(slug)
    let row = await findArticleRow(slug)
    if (!row) return { status: 'not_found' }
    if (row.authorId !== userId) {
      // Do not leak private draft slug existence via a 403 oracle.
      return row.status === 'draft' ? { status: 'not_found' } : { status: 'forbidden' }
    }

    const settled = await settleArticleCommentModes(row, userId, () => true)
    if (settled.status !== 'ok') return settled
    row = settled.row
    const { managedTypes, slugMode, standalonePluralMode } = settled

    await deleteMany(ARTICLE_TAGS, [{ field: 'articleId', operator: '=', value: row.id }])
    await runOptionalTableStep('comments', () =>
      detachAndDeleteArticleComments(row, managedTypes, slugMode, standalonePluralMode),
    )
    await runOptionalTableStep(REACTIONS, () =>
      deleteMany(REACTIONS, [
        { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
        { field: 'resourceId', operator: '=', value: row.id },
      ]),
    )
    await deleteById(ARTICLES, row.id)
    return { status: 'ok', article: row.id }
  }

  const activeTx = getActiveTransaction()
  const outcome = activeTx
    ? await runSerializedMutationInTx(activeTx, executeDelete)
    : hasPool() && typeof getPool().transaction === 'function'
      ? await withTransaction(() => {
          const tx = getActiveTransaction()
          return tx ? runSerializedMutationInTx(tx, executeDelete) : executeDelete()
        })
      : await executeDelete()
  if (outcome.status !== 'ok') return outcome

  await removeArticleSearch(outcome.article)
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
  let reactionMod: typeof ApiReaction
  try {
    reactionMod = await import('@molecule/api-resource-reaction')
  } catch (error) {
    if (isMissingModuleError(error, '@molecule/api-resource-reaction')) {
      throw new ArticleFeatureUnavailableError(
        'reactions',
        "Article favorites require '@molecule/api-resource-reaction' to be installed",
      )
    }
    throw error
  }
  try {
    if (favorite) {
      await reactionMod.addReaction(ARTICLE_RESOURCE_TYPE, row.id, userId, FAVORITE_REACTION)
    } else {
      await reactionMod.removeReaction(ARTICLE_RESOURCE_TYPE, row.id, userId, FAVORITE_REACTION)
    }
  } catch (error) {
    if (isMissingTableError(error, REACTIONS)) {
      throw new ArticleFeatureUnavailableError(
        'reactions',
        `Article favorites require the '${REACTIONS}' table from '@molecule/api-resource-reaction'`,
      )
    }
    throw error
  }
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
const RESOURCE_ID_RESOLVERS_KEY = Symbol.for('@molecule/api-resource/id-resolvers')
const RESOURCE_ID_RESOLVER_OPTOUTS_KEY = Symbol.for('@molecule/api-resource/id-resolver-opt-outs')
const RESOURCE_TYPE_ALIASES_KEY = Symbol.for('@molecule/api-resource/type-aliases')
const CANONICAL_ARTICLE_RESOLVER_KEY = Symbol.for(
  '@molecule/api-resource/article-canonical-id-resolver',
)

const isCanonicalArticleResolver = (fn: unknown): boolean =>
  typeof fn === 'function' && Reflect.get(fn, CANONICAL_ARTICLE_RESOLVER_KEY) === true

/** Resolves a resource type transitively through the shared alias map (cycle-safe). */
function resolveCanonicalTypeFromMap(
  aliases: Map<string, string> | undefined,
  resourceType: string,
): string {
  if (!aliases) return resourceType
  let current = resourceType
  const seen = new Set<string>()
  while (aliases.has(current) && !seen.has(current)) {
    seen.add(current)
    current = aliases.get(current)!
  }
  return current
}

/**
 * Returns `canonicalType` plus every alias in `aliases` that transitively resolves to
 * `canonicalType` (for example `['articles', 'entry', 'entries']` for `entries -> entry -> articles`).
 */
function getTransitiveAliasedTypes(
  aliases: Map<string, string> | undefined,
  canonicalType: string,
): string[] {
  const types = new Set<string>([canonicalType])
  if (aliases) {
    for (const [alias, target] of aliases.entries()) {
      if (resolveCanonicalTypeFromMap(aliases, target) === canonicalType) {
        types.add(alias)
      }
    }
  }
  return [...types]
}

/**
 * Returns every comment `resourceType` managed by articles: always `'article'`, plus every
 * alias that transitively resolves to `'article'` (for example `'entry'` and `'articles'` in
 * `articles -> entry -> article`).
 *
 * On cold start (zero policies registered and no explicit alias for `'articles'`), also
 * includes `'articles'` (and its transitive aliases) ONLY when neither `'articles'` nor `'*'`
 * has a standalone resolver and `'articles'` has no explicit opt-out.
 */
function getManagedArticleCommentResourceTypes(): string[] {
  const holder = globalThis as typeof globalThis & {
    [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, ResourceAccessCheck>
    [RESOURCE_ID_RESOLVERS_KEY]?: Map<string, ResourceIdResolver>
    [RESOURCE_ID_RESOLVER_OPTOUTS_KEY]?: Set<string>
    [RESOURCE_TYPE_ALIASES_KEY]?: Map<string, string>
  }
  const aliases = holder[RESOURCE_TYPE_ALIASES_KEY]
  const managed = new Set<string>(getTransitiveAliasedTypes(aliases, ARTICLE_RESOURCE_TYPE))

  const policies = holder[RESOURCE_ACCESS_POLICIES_KEY]
  const resolvers = holder[RESOURCE_ID_RESOLVERS_KEY]
  const optOuts = holder[RESOURCE_ID_RESOLVER_OPTOUTS_KEY]
  const hasExplicitArticlesAlias = Boolean(aliases?.has('articles'))
  const hasStandaloneArticlesResolver = Boolean(resolvers?.has('articles'))
  const hasStandaloneWildcardResolver = Boolean(resolvers?.has('*'))
  const hasArticlesOptOut = Boolean(optOuts?.has('articles'))

  if (
    (!policies || policies.size === 0) &&
    !hasExplicitArticlesAlias &&
    !hasStandaloneArticlesResolver &&
    !hasStandaloneWildcardResolver &&
    !hasArticlesOptOut
  ) {
    for (const pluralType of getTransitiveAliasedTypes(aliases, 'articles')) {
      managed.add(pluralType)
    }
  }

  return [...managed]
}

/**
 * Returns `true` when article rename, delete, or migration operations may rewrite singular
 * `'article'` slug-keyed comment rows to article UUIDs (only when canonical article UUID
 * resolution is active and has not been explicitly opted out via `{ resolveResourceId: null }`).
 */
function canAutoMigrateSingularArticleSlugs(): boolean {
  const holder = globalThis as typeof globalThis & {
    [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, ResourceAccessCheck>
    [RESOURCE_ID_RESOLVERS_KEY]?: Map<string, ResourceIdResolver>
    [RESOURCE_ID_RESOLVER_OPTOUTS_KEY]?: Set<string>
  }
  const optOuts = holder[RESOURCE_ID_RESOLVER_OPTOUTS_KEY]
  if (optOuts?.has(ARTICLE_RESOURCE_TYPE)) return false

  const policies = holder[RESOURCE_ACCESS_POLICIES_KEY]
  const resolvers = holder[RESOURCE_ID_RESOLVERS_KEY]

  if (!policies || policies.size === 0) {
    const activeResolver = resolvers?.get(ARTICLE_RESOURCE_TYPE) ?? resolvers?.get('*')
    return !activeResolver || isCanonicalArticleResolver(activeResolver)
  }

  const wildcardResolver = optOuts?.has('*')
    ? undefined
    : (resolvers?.get('*') ?? policies.get('*')?.resolveResourceId)
  const articleResolver =
    resolvers?.get(ARTICLE_RESOURCE_TYPE) ??
    policies.get(ARTICLE_RESOURCE_TYPE)?.resolveResourceId ??
    wildcardResolver
  return isCanonicalArticleResolver(articleResolver)
}

type ArticleSlugCommentMode = 'uuid' | 'slug' | 'none'

/**
 * Determines how comments keyed by an article's slug should be handled during article
 * rename, delete, and explicit migration:
 *
 * - `'uuid'`: canonical UUID resolution is active (or a custom resolver maps `row.slug` to
 *   `row.id`), so slug comments canonicalize to `row.id`.
 * - `'slug'`: resolution is explicitly disabled (`{ resolveResourceId: null }`), omitted, or
 *   maps `row.slug` to `row.slug` (identity resolution), so slug comments move to `newSlug`
 *   on rename and are deleted with the article so slug reuse cannot transfer them.
 * - `'none'`: a custom resolver maps `row.slug` to `null`/`undefined` or an unrelated key,
 *   so `row.slug` rows are left untouched.
 */
async function resolveArticleSlugCommentMode(
  row: Pick<ArticleRow, 'id' | 'slug'>,
): Promise<ArticleSlugCommentMode> {
  if (canAutoMigrateSingularArticleSlugs()) return 'uuid'

  const holder = globalThis as typeof globalThis & {
    [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, ResourceAccessCheck>
    [RESOURCE_ID_RESOLVERS_KEY]?: Map<string, ResourceIdResolver>
    [RESOURCE_ID_RESOLVER_OPTOUTS_KEY]?: Set<string>
  }
  const optOuts = holder[RESOURCE_ID_RESOLVER_OPTOUTS_KEY]
  if (optOuts?.has(ARTICLE_RESOURCE_TYPE)) return 'slug'

  const policies = holder[RESOURCE_ACCESS_POLICIES_KEY]
  const resolvers = holder[RESOURCE_ID_RESOLVERS_KEY]
  const wildcardResolver = optOuts?.has('*')
    ? undefined
    : (resolvers?.get('*') ?? policies?.get('*')?.resolveResourceId)
  const activeResolver =
    resolvers?.get(ARTICLE_RESOURCE_TYPE) ??
    policies?.get(ARTICLE_RESOURCE_TYPE)?.resolveResourceId ??
    wildcardResolver

  if (!activeResolver) return 'slug'
  const resolved = await activeResolver({
    resourceType: ARTICLE_RESOURCE_TYPE,
    resourceId: row.slug,
  })
  if (typeof resolved !== 'string') return 'none'
  const trimmed = resolved.trim()
  if (trimmed === row.id) return 'uuid'
  if (trimmed === row.slug) return 'slug'
  return 'none'
}

/**
 * Checks whether unaliased `'articles'` comments are backed by the `articles` table under
 * a standalone cold-start plural resolver (`policies.size === 0` and `'articles'` is not in
 * `managedTypes`). Preserves `resourceType: 'articles'` on rename and cleans up on delete
 * without rewriting `'articles'` to `'article'` during `migrateArticleCommentResourceIds()`.
 */
async function resolveStandaloneColdPluralMode(
  row: Pick<ArticleRow, 'id' | 'slug'>,
  managedTypes: readonly string[],
): Promise<ArticleSlugCommentMode> {
  if (managedTypes.includes('articles')) return 'none'
  const holder = globalThis as typeof globalThis & {
    [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, ResourceAccessCheck>
    [RESOURCE_ID_RESOLVERS_KEY]?: Map<string, ResourceIdResolver>
    [RESOURCE_TYPE_ALIASES_KEY]?: Map<string, string>
  }
  const policies = holder[RESOURCE_ACCESS_POLICIES_KEY]
  if (policies && policies.size > 0) return 'none'
  if (holder[RESOURCE_TYPE_ALIASES_KEY]?.has('articles')) return 'none'
  const pluralResolver =
    holder[RESOURCE_ID_RESOLVERS_KEY]?.get('articles') ??
    holder[RESOURCE_ID_RESOLVERS_KEY]?.get('*')
  if (!pluralResolver) return 'none'
  const resolved = await pluralResolver({ resourceType: 'articles', resourceId: row.slug })
  if (typeof resolved !== 'string') return 'none'
  const trimmed = resolved.trim()
  if (trimmed === row.id) return 'uuid'
  if (trimmed === row.slug) return 'slug'
  return 'none'
}

/**
 * Updates matching article comments inside `comments`, updating root rows (`parentId IS NULL`)
 * first so schemas with composite `ON UPDATE CASCADE` foreign keys cascade replies cleanly
 * before a follow-up pass handles any remaining rows on legacy schemas without `ON UPDATE CASCADE`.
 * Counts rows moved out of the matching predicate so cascaded child updates are accurately
 * reflected in `affected`.
 */
async function rekeyArticleComments(
  where: WhereCondition[],
  patch: Record<string, unknown>,
): Promise<{ executed: false } | { executed: true; affected: number }> {
  const before = await runOptionalTableStep('comments', () => count('comments', where))
  if (!before.executed) return { executed: false }
  const roots = await runOptionalTableStep('comments', () =>
    updateMany('comments', [...where, { field: 'parentId', operator: 'is_null' }], patch),
  )
  if (!roots.executed) return { executed: false }
  const rest = await runOptionalTableStep('comments', () => updateMany('comments', where, patch))
  if (!rest.executed) return { executed: false }
  const directAffected = roots.value.affected + rest.value.affected
  if (before.value > directAffected && directAffected > 0) {
    const after = await runOptionalTableStep('comments', () => count('comments', where))
    if (!after.executed) return { executed: false }
    return {
      executed: true,
      affected: Math.max(directAffected, Math.max(0, before.value - after.value)),
    }
  }
  return { executed: true, affected: directAffected }
}

type ResourceIdResolver = (context: {
  resourceType: string
  resourceId: string
}) => string | null | undefined | Promise<string | null | undefined>

type ResourceAccessCheck = ((context: {
  resourceType: string
  resourceId: string
  action: 'read' | 'create' | 'moderate'
  viewerId?: string | null
}) => boolean | Promise<boolean>) & {
  resolveResourceId?: ResourceIdResolver
}

/**
 * Public signature of {@link checkArticleResourceAccess}, keeping `resourceType` optional
 * and the return type strictly `Promise<boolean>` for full backward compatibility.
 */
export type ArticleResourceAccessCheck = ((context: {
  resourceType?: string
  resourceId: string
  action: 'read' | 'create' | 'moderate'
  viewerId?: string | null
}) => Promise<boolean>) & {
  /** Canonical ID resolver mapping an article slug or UUID to its immutable article UUID. */
  resolveResourceId: typeof resolveArticleResourceId
}

/**
 * Resolves an article reference (UUID or slug) to its canonical immutable article UUID.
 * Returns `null` when no matching article exists. Pure read-only lookup.
 *
 * @param context - Resource lookup context.
 * @param context.resourceId - Article UUID or slug.
 * @returns The article's canonical UUID, or `null` when not found.
 */
export async function resolveArticleResourceId(context: {
  resourceType?: string
  resourceId: string
}): Promise<string | null> {
  const byId = UUID.test(context.resourceId)
    ? await findById<ArticleRow>(ARTICLES, context.resourceId)
    : null
  const row = byId ?? (await findArticleRow(context.resourceId))
  return row ? row.id : null
}
Object.assign(resolveArticleResourceId, { [CANONICAL_ARTICLE_RESOLVER_KEY]: true })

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
export const checkArticleResourceAccess: ArticleResourceAccessCheck = Object.assign(
  async function checkArticleResourceAccess(context: {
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
    return (
      row.status !== 'draft' || (Boolean(context.viewerId) && row.authorId === context.viewerId)
    )
  },
  { resolveResourceId: resolveArticleResourceId },
)

/**
 * Registers {@link checkArticleResourceAccess}, {@link resolveArticleResourceId}, and the
 * `'articles' -> 'article'` canonical type alias in the shared process-wide resource access
 * registries read by polymorphic resource packages such as `@molecule/api-resource-comment`.
 *
 * Existing custom policies registered under `'article'` are kept (and mirrored onto the
 * `'articles'` alias so plural requests can never bypass a custom `'article'` policy) unless
 * `force` is `true`. Canonical UUID resolution is registered independently so custom policies
 * do not disable slug canonicalization unless they explicitly register their own resolver.
 *
 * Registration is explicit (called by `createArticleRouter()` and `createArticleHandlers()` by
 * default) and never runs as an import-time side effect.
 *
 * @param force - When `true`, replaces any existing policy, resolver, and alias for `'article'` / `'articles'`.
 */
export function registerArticleResourceAccess(force = false): void {
  const holder = globalThis as typeof globalThis & {
    [RESOURCE_ACCESS_POLICIES_KEY]?: Map<string, ResourceAccessCheck>
    [RESOURCE_ID_RESOLVERS_KEY]?: Map<string, ResourceIdResolver>
    [RESOURCE_ID_RESOLVER_OPTOUTS_KEY]?: Set<string>
    [RESOURCE_TYPE_ALIASES_KEY]?: Map<string, string>
  }
  holder[RESOURCE_ACCESS_POLICIES_KEY] ??= new Map<string, ResourceAccessCheck>()
  holder[RESOURCE_ID_RESOLVERS_KEY] ??= new Map<string, ResourceIdResolver>()
  holder[RESOURCE_ID_RESOLVER_OPTOUTS_KEY] ??= new Set<string>()
  holder[RESOURCE_TYPE_ALIASES_KEY] ??= new Map<string, string>()

  const policies = holder[RESOURCE_ACCESS_POLICIES_KEY]
  const resolvers = holder[RESOURCE_ID_RESOLVERS_KEY]
  const optOuts = holder[RESOURCE_ID_RESOLVER_OPTOUTS_KEY]
  const aliases = holder[RESOURCE_TYPE_ALIASES_KEY]

  if (force) {
    optOuts.delete(ARTICLE_RESOURCE_TYPE)
    optOuts.delete('articles')
  }

  // If the application already registered an independent policy on `'articles'` without
  // aliasing `'articles'` (directly or transitively) to `'article'`, leave `'articles'`
  // completely untouched and unaliased so default router initialization never shadows it.
  const hasIndependentPluralPolicy =
    !force &&
    policies.has('articles') &&
    resolveCanonicalTypeFromMap(aliases, 'articles') !== ARTICLE_RESOURCE_TYPE

  if (hasIndependentPluralPolicy) {
    if (!policies.has(ARTICLE_RESOURCE_TYPE)) {
      policies.set(ARTICLE_RESOURCE_TYPE, checkArticleResourceAccess)
    }
    if (!resolvers.has(ARTICLE_RESOURCE_TYPE) && !optOuts.has(ARTICLE_RESOURCE_TYPE)) {
      const singularResolver =
        policies.get(ARTICLE_RESOURCE_TYPE)?.resolveResourceId ?? resolveArticleResourceId
      resolvers.set(ARTICLE_RESOURCE_TYPE, singularResolver)
    }
    return
  }

  if (force || !aliases.has('articles')) {
    aliases.set('articles', ARTICLE_RESOURCE_TYPE)
  }

  // If either `'article'` or the aliased `'articles'` explicitly opted out of ID resolution
  // (`{ resolveResourceId: null }`), keep BOTH opted out so neither side re-enables UUID resolution.
  if (!force && (optOuts.has(ARTICLE_RESOURCE_TYPE) || optOuts.has('articles'))) {
    optOuts.add(ARTICLE_RESOURCE_TYPE)
    optOuts.add('articles')
    resolvers.delete(ARTICLE_RESOURCE_TYPE)
    resolvers.delete('articles')
  }

  // Mirror an existing custom `'article'` (or promoted `'articles'`) policy across both keys so
  // plural requests never bypass custom authorization and default init never replaces an aliased policy.
  const existingCustomPolicy = policies.get(ARTICLE_RESOURCE_TYPE) ?? policies.get('articles')
  const canonicalPolicy =
    force || !existingCustomPolicy ? checkArticleResourceAccess : existingCustomPolicy

  // Mirror an existing custom `'article'` (or `'articles'`) ID resolver across both keys so
  // installing the default singular `'article'` resolver never shadows a pre-registered `'articles'` resolver.
  const existingCustomResolver =
    resolvers.get(ARTICLE_RESOURCE_TYPE) ??
    resolvers.get('articles') ??
    existingCustomPolicy?.resolveResourceId
  const canonicalResolver =
    force || !existingCustomResolver ? resolveArticleResourceId : existingCustomResolver

  for (const key of ARTICLE_RESOURCE_TYPES) {
    if (force || !policies.has(key)) {
      policies.set(key, canonicalPolicy)
    }
    if (force || (!resolvers.has(key) && !optOuts.has(key))) {
      resolvers.set(key, canonicalResolver)
    }
  }
}

/**
 * Explicitly and transactionally migrates legacy `comments` rows across all articles to match
 * the active alias and canonical ID resolution configuration:
 *
 * - When canonical article UUID resolution is active, rewrites slug-keyed rows to `article.id`
 *   and normalizes aliased plural types (or `'articles'` on cold start when no standalone
 *   plural or wildcard ID resolver is registered) to `'article'`.
 * - When a standalone plural (`'articles'`) or wildcard (`'*'`) ID resolver is registered on
 *   cold start without an explicit `'articles' -> 'article'` alias, preserves the plural
 *   resource types (including aliases targeting `'articles'`) while upgrading legacy slug
 *   `resourceId` values to `article.id` whenever canonical article UUID resolution is active.
 * - When `'articles'` is aliased to `'article'` with disabled or custom/identity ID resolution,
 *   normalizes aliased `resourceType` values to `'article'` while preserving each row's
 *   `resourceId` unchanged so slug-keyed threads remain visible in list, count, and read queries.
 * - Independent unaliased `'articles'` rows with registered policies are never touched.
 *
 * Runs inside a single database transaction when supported so any failure rolls back every
 * prior article's migration atomically. Returns `0` when the optional `comments` table is
 * absent and propagates any real database errors.
 *
 * @returns The number of comment rows migrated.
 */
export async function migrateArticleCommentResourceIds(): Promise<number> {
  const managedTypes = getManagedArticleCommentResourceTypes()
  const managedAliases = managedTypes.filter((type) => type !== ARTICLE_RESOURCE_TYPE)

  const execute = async (): Promise<number> => {
    let migrated = 0
    const pageSize = 500
    let lastArticleId: string | null = null
    for (;;) {
      const where: WhereCondition[] =
        lastArticleId !== null ? [{ field: 'id', operator: '>', value: lastArticleId }] : []
      const rows = await findMany<Pick<ArticleRow, 'id' | 'slug'>>(ARTICLES, {
        where,
        orderBy: [{ field: 'id', direction: 'asc' }],
        select: ['id', 'slug'],
        limit: pageSize,
      })
      for (const initialRow of rows) {
        const tx = getActiveTransaction()
        const migrateRow = async (): Promise<boolean> => {
          const rowFrame = tx ? getTxMutationHeldAls().getStore()?.get(tx) : undefined
          let row: Pick<ArticleRow, 'id' | 'slug'> | null = initialRow
          let slugMode: ArticleSlugCommentMode = 'none'
          let standalonePluralMode: ArticleSlugCommentMode = 'none'
          let settledRow = false
          for (let pass = 0; pass < 64 && row; pass += 1) {
            const nestedBefore = rowFrame?.nestedCount ?? 0
            slugMode = await resolveArticleSlugCommentMode(row)
            standalonePluralMode = await resolveStandaloneColdPluralMode(row, managedTypes)
            if (rowFrame) {
              await drainTailUntilStable(rowFrame)
            }
            if ((rowFrame?.nestedCount ?? 0) <= nestedBefore) {
              if (rowFrame) rowFrame.active = false
              settledRow = true
              break
            }
            row = await findById<Pick<ArticleRow, 'id' | 'slug'>>(ARTICLES, row.id)
          }
          if (!row) {
            if (rowFrame) {
              rowFrame.active = false
              await drainTailUntilStable(rowFrame)
            }
            return true
          }
          if (!settledRow) {
            if (rowFrame) {
              rowFrame.active = false
              await drainTailUntilStable(rowFrame)
            }
            throw new Error('Article comment mode did not settle after repeated nested mutations')
          }
          const matchSlug = slugMode !== 'none' && (await shouldMatchArticleSlugForComments(row))
          if (slugMode === 'uuid' && matchSlug) {
            const slugStep = await rekeyArticleComments(
              [
                managedTypes.length > 1
                  ? { field: 'resourceType', operator: 'in', value: managedTypes }
                  : { field: 'resourceType', operator: '=', value: ARTICLE_RESOURCE_TYPE },
                { field: 'resourceId', operator: '=', value: row.slug },
              ],
              { resourceType: ARTICLE_RESOURCE_TYPE, resourceId: row.id },
            )
            if (!slugStep.executed) return false
            migrated += slugStep.affected
          }
          if (managedAliases.length > 0) {
            const aliasIds = slugMode === 'slug' && matchSlug ? [row.id, row.slug] : [row.id]
            const aliasStep = await rekeyArticleComments(
              [
                managedAliases.length > 1
                  ? { field: 'resourceType', operator: 'in', value: managedAliases }
                  : { field: 'resourceType', operator: '=', value: managedAliases[0]! },
                aliasIds.length > 1
                  ? { field: 'resourceId', operator: 'in', value: aliasIds }
                  : { field: 'resourceId', operator: '=', value: row.id },
              ],
              { resourceType: ARTICLE_RESOURCE_TYPE },
            )
            if (!aliasStep.executed) return false
            migrated += aliasStep.affected
          }
          if (standalonePluralMode === 'uuid' && (await shouldMatchArticleSlugForComments(row))) {
            const aliases = (
              globalThis as typeof globalThis & {
                [RESOURCE_TYPE_ALIASES_KEY]?: Map<string, string>
              }
            )[RESOURCE_TYPE_ALIASES_KEY]
            const standalonePluralTypes = getTransitiveAliasedTypes(aliases, 'articles')
            const standaloneStep = await rekeyArticleComments(
              [
                standalonePluralTypes.length > 1
                  ? { field: 'resourceType', operator: 'in', value: standalonePluralTypes }
                  : { field: 'resourceType', operator: '=', value: 'articles' },
                { field: 'resourceId', operator: '=', value: row.slug },
              ],
              { resourceId: row.id },
            )
            if (!standaloneStep.executed) return false
            migrated += standaloneStep.affected
          }
          return true
        }
        const ok = tx ? await runSerializedMutationInTx(tx, migrateRow) : await migrateRow()
        if (!ok) return 0
      }
      if (rows.length < pageSize) break
      lastArticleId = rows[rows.length - 1]!.id
    }
    return migrated
  }

  const activeTx = getActiveTransaction()
  if (activeTx) {
    return runSerializedMutationInTx(activeTx, execute)
  }
  if (hasPool() && typeof getPool().transaction === 'function') {
    return withTransaction(() => {
      const tx = getActiveTransaction()
      return tx ? runSerializedMutationInTx(tx, execute) : execute()
    })
  }
  return execute()
}
