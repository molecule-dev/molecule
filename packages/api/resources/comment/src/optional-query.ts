/**
 * Internal catalog-checked and savepoint-safe optional-table query helpers for
 * `@molecule/api-resource-comment`.
 *
 * @module
 */

import {
  type DatabaseTransaction,
  findById,
  findMany,
  findOne,
  getActiveTransaction,
  getPool,
  hasPool,
  hasStore,
} from '@molecule/api-database'

const TX_SAVEPOINT_QUEUE_KEY = Symbol.for('@molecule/api-resource/tx-savepoint-queue')
const TX_SAVEPOINT_SEQ_KEY = Symbol.for('@molecule/api-resource/tx-savepoint-seq')
const POOL_DIALECT_KEY = Symbol.for('@molecule/api-resource/pool-dialect')
const SQLITE_SCHEMAS = new Set(['main', 'temp'])
const PG_SCHEMAS = new Set(['public'])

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

/** Checks whether `tableName` exists in `tx` via a pure read-only catalog query. */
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

/** Checks whether `columnName` exists on `tableName` in `tx` via a pure read-only catalog query. */
async function isColumnPresentInTx(
  tx: DatabaseTransaction,
  dialect: Exclude<SqlDialect, 'unknown'>,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  if (dialect === 'sqlite') {
    const res = await tx.query<{ ok?: unknown }>(
      'SELECT 1 AS ok FROM pragma_table_info(?) WHERE lower(name) = lower(?) LIMIT 1',
      [tableName, columnName],
    )
    return (res.rows?.length ?? 0) > 0
  }
  if (dialect === 'postgresql') {
    const res = await tx.query<{ ok?: unknown }>(
      `SELECT 1 AS ok
       FROM pg_catalog.pg_attribute a
       JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
         AND pg_catalog.pg_table_is_visible(c.oid)
         AND c.relname = $1
         AND a.attname = $2
         AND a.attnum > 0
         AND NOT a.attisdropped
       LIMIT 1`,
      [tableName, columnName],
    )
    return (res.rows?.length ?? 0) > 0
  }
  const res = await tx.query<{ ok?: unknown }>(
    `SELECT 1 AS ok
     FROM information_schema.columns
     WHERE table_schema = DATABASE()
       AND LOWER(table_name) = LOWER(?)
       AND LOWER(column_name) = LOWER(?)
     LIMIT 1`,
    [tableName, columnName],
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
 * Parses a complete SQL table or column identifier expression (1 or 2 `.`-separated
 * segments), returning `null` if any trailing unparsed characters remain. Preserves
 * exact case when `preserveCase` is `true` (PostgreSQL identifiers).
 */
function parseSqlIdentifier(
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
    const ident = normalize(inner.slice(dot + 1))
    if (!schema || !ident) return null
    return allowedSchemas === 'any' || allowedSchemas.has(schema) ? ident : `${schema}.${ident}`
  }

  const first = readSqlIdentToken(trimmed, 0)
  if (!first) return null
  if (first.nextPos === trimmed.length) {
    if (options?.allowDoubleQuotedCompound && trimmed.startsWith('"')) {
      const dot = first.value.indexOf('.')
      if (dot !== -1 && first.value.indexOf('.', dot + 1) === -1) {
        const schema = normalize(first.value.slice(0, dot))
        const ident = normalize(first.value.slice(dot + 1))
        if (schema && ident && (allowedSchemas === 'any' || allowedSchemas.has(schema))) {
          return ident
        }
      }
    }
    return normalize(first.value)
  }
  if (trimmed[first.nextPos] !== '.') return null
  const second = readSqlIdentToken(trimmed, first.nextPos + 1)
  if (!second || second.nextPos !== trimmed.length) return null
  const schema = normalize(first.value)
  const ident = normalize(second.value)
  return allowedSchemas === 'any' || allowedSchemas.has(schema) ? ident : `${schema}.${ident}`
}

/**
 * Extracts the exact missing table name reported by SQLite, PostgreSQL, or MySQL
 * before any appended SQL query context (`in: ...`). Never accepts identifier prefixes
 * (`main.comments-audit`) or case-mismatched PostgreSQL quoted identifiers (`"Comments"`).
 *
 * @param message - Database error message.
 * @returns The extracted table name and case-sensitivity flag, or `null`.
 */
export function extractMissingTableName(
  message: string,
): { name: string; caseSensitive: boolean } | null {
  const beforeSql = (message.split(/\s+(?:\u2014|--)\s+in:\s+/i)[0] ?? message).trim()

  const sqliteMatch = /\bno such table:\s*(.+?)\s*$/i.exec(beforeSql)
  if (sqliteMatch?.[1]) {
    const name = parseSqlIdentifier(sqliteMatch[1], SQLITE_SCHEMAS)
    return name ? { name, caseSensitive: false } : null
  }

  const pgMatch = /\brelation\s+(.+?)\s+does not exist\b/i.exec(beforeSql)
  if (pgMatch?.[1]) {
    const name = parseSqlIdentifier(pgMatch[1], PG_SCHEMAS, {
      allowDoubleQuotedCompound: true,
      preserveCase: true,
    })
    return name ? { name, caseSensitive: true } : null
  }

  const mysqlMatch = /\btable\s+(.+?)\s+doesn't exist\b/i.exec(beforeSql)
  if (mysqlMatch?.[1]) {
    const name = parseSqlIdentifier(mysqlMatch[1], 'any', { allowSingleQuotedCompound: true })
    return name ? { name, caseSensitive: false } : null
  }

  return null
}

/**
 * Checks whether an error specifically reports that `tableName` itself does not exist.
 *
 * @param error - Thrown database error (inspects `.cause` chains).
 * @param tableName - Target optional table name.
 * @returns `true` only when the missing table reported by the database matches `tableName`.
 */
export function isMissingTableError(error: unknown, tableName: string): boolean {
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

/** Extracts an exact missing column name from SQLite, PostgreSQL, or MySQL error messages. */
function extractMissingColumnName(
  message: string,
): { name: string; caseSensitive: boolean } | null {
  const beforeSql = (message.split(/\s+(?:\u2014|--)\s+in:\s+/i)[0] ?? message).trim()

  const sqliteMatch =
    /\bno such column:\s*(.+?)(?:\s+-\s+should this be a string literal in single-quotes\?)?\s*$/i.exec(
      beforeSql,
    )
  if (sqliteMatch?.[1]) {
    const name = parseSqlIdentifier(sqliteMatch[1], 'any')
    return name ? { name, caseSensitive: false } : null
  }

  const pgMatch = /\bcolumn\s+(.+?)\s+does not exist\b/i.exec(beforeSql)
  if (pgMatch?.[1]) {
    const name = parseSqlIdentifier(pgMatch[1], 'any', {
      allowDoubleQuotedCompound: true,
      preserveCase: true,
    })
    return name ? { name, caseSensitive: true } : null
  }

  const mysqlMatch = /\bunknown column\s+(.+?)\s+in\b/i.exec(beforeSql)
  if (mysqlMatch?.[1]) {
    const name = parseSqlIdentifier(mysqlMatch[1], 'any', { allowSingleQuotedCompound: true })
    return name ? { name, caseSensitive: false } : null
  }

  return null
}

/**
 * Checks whether an error specifically reports that `columnName` is absent.
 *
 * @param error - Thrown database error (inspects `.cause` chains).
 * @param columnName - Target optional column name.
 * @returns `true` only when the missing column reported by the database matches `columnName`.
 */
export function isMissingColumnError(error: unknown, columnName: string): boolean {
  const lowerTarget = columnName.toLowerCase()
  const checked = new Set<unknown>()
  let current: unknown = error
  while (current && typeof current === 'object' && !checked.has(current)) {
    checked.add(current)
    const err = current as { message?: unknown; cause?: unknown }
    if (typeof err.message === 'string') {
      const missing = extractMissingColumnName(err.message)
      if (missing !== null) {
        return missing.caseSensitive ? missing.name === columnName : missing.name === lowerTarget
      }
    }
    current = err.cause
  }
  return false
}

/**
 * Executes a query against an optional table (`articles`, `comments`, `users`).
 * Inside an active SQL transaction on SQLite, PostgreSQL/PGlite, or MySQL, checks table
 * (and optional column) presence via a pure read-only catalog query so absent optional
 * tables never trigger a failing statement or `ROLLBACK TO SAVEPOINT` (preventing both
 * PostgreSQL `25P02` aborts and rollback of concurrent sibling writes in the same tx).
 * Falls back to serialized `SAVEPOINT` recovery only for synthetic mock transactions.
 *
 * @param tableName - Expected optional table name.
 * @param fn - Async query callback.
 * @param allowMissingColumn - Optional column name whose absence is also handled gracefully.
 * @returns `{ ok: true, value }` on success or `{ ok: false, reason }` when absent.
 */
export async function runOptionalStep<T>(
  tableName: string,
  fn: () => Promise<T>,
  allowMissingColumn?: string,
): Promise<{ ok: true; value: T } | { ok: false; reason: 'missing_table' | 'missing_column' }> {
  const tx = getActiveTransaction()
  if (!tx || typeof tx.query !== 'function') {
    try {
      return { ok: true, value: await fn() }
    } catch (error) {
      if (isMissingTableError(error, tableName)) {
        return { ok: false, reason: 'missing_table' }
      }
      if (allowMissingColumn && isMissingColumnError(error, allowMissingColumn)) {
        return { ok: false, reason: 'missing_column' }
      }
      throw error
    }
  }

  const dialect = await detectTxDialect(tx)
  if (dialect !== 'unknown') {
    if (!(await isTablePresentInTx(tx, dialect, tableName))) {
      return { ok: false, reason: 'missing_table' }
    }
    if (
      allowMissingColumn &&
      !(await isColumnPresentInTx(tx, dialect, tableName, allowMissingColumn))
    ) {
      return { ok: false, reason: 'missing_column' }
    }
    return { ok: true, value: await fn() }
  }

  return withSerializedTxSavepoint(tx, async () => {
    const safeTable = tableName.replace(/[^a-z0-9_]/gi, '_')
    const sp = `mol_cmt_${safeTable}_${nextSavepointSeq()}`
    await tx.query(`SAVEPOINT ${sp}`)
    let value: T
    try {
      value = await fn()
    } catch (error) {
      // Recover the savepoint before inspecting the error. If savepoint recovery fails,
      // let the recovery failure propagate so a broken transaction is never treated as absent.
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`)
      await tx.query(`RELEASE SAVEPOINT ${sp}`)
      if (isMissingTableError(error, tableName)) {
        return { ok: false, reason: 'missing_table' }
      }
      if (allowMissingColumn && isMissingColumnError(error, allowMissingColumn)) {
        return { ok: false, reason: 'missing_column' }
      }
      throw error
    }
    await tx.query(`RELEASE SAVEPOINT ${sp}`)
    return { ok: true, value }
  })
}

/**
 * Checks whether the optional `articles` table exists in the currently bonded store.
 *
 * @returns `true` when a store is bonded and the `articles` table is present.
 */
export async function isArticlesTablePresent(): Promise<boolean> {
  if (!hasStore()) return false
  const step = await runOptionalStep('articles', () =>
    findMany<Record<string, unknown>>('articles', { limit: 1 }),
  )
  return step.ok
}

const UUID_RE = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

/**
 * Looks up the immutable article UUID matching `resourceId` (by `id` or `slug`) when the
 * optional `articles` table exists. Returns `{ tablePresent: false }` when no store is
 * bonded or the `articles` table is absent, or `{ tablePresent: true, id: string | null }`
 * when the `articles` table exists.
 *
 * @param resourceId - Target article UUID or slug.
 * @returns Table presence and matching article UUID (or `null` when no article matches).
 */
export async function lookupOptionalArticleId(
  resourceId: string,
): Promise<{ tablePresent: false } | { tablePresent: true; id: string | null }> {
  if (!hasStore()) return { tablePresent: false }
  if (UUID_RE.test(resourceId)) {
    const byId = await runOptionalStep('articles', () =>
      findById<{ id: string }>('articles', resourceId),
    )
    if (!byId.ok) return { tablePresent: false }
    if (byId.value) return { tablePresent: true, id: byId.value.id }
  }
  const bySlug = await runOptionalStep(
    'articles',
    () =>
      findOne<{ id: string }>('articles', [{ field: 'slug', operator: '=', value: resourceId }]),
    'slug',
  )
  if (!bySlug.ok) {
    return bySlug.reason === 'missing_table'
      ? { tablePresent: false }
      : { tablePresent: true, id: null }
  }
  return { tablePresent: true, id: bySlug.value ? bySlug.value.id : null }
}
