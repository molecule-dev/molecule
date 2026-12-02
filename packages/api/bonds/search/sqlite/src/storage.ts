import {
  getActiveTransaction,
  getPool,
  hasPool,
  query,
  withTransaction,
} from '@molecule/api-database'
import type { IndexSchema } from '@molecule/api-search'

/**
 * Indexes already ensured on a concrete database pool, WeakMap-keyed on `pool.query`.
 * Because `@molecule/api-database-sqlite`'s default `pool` proxy delegates `get('query')`
 * to the active underlying `createPool()` instance, `closeDefaultPool()` or `setPool(newPool)`
 * yields a fresh function reference and automatically invalidates cached entries with zero leaks.
 */
const ensuredIndexes = new WeakMap<object, Set<string>>()
const pendingCreations = new WeakMap<object, Map<string, Promise<void>>>()

/** Returns the cache key for the active concrete pool, or null inside a transaction / unbonded mock. */
function poolCacheKey(): object | null {
  if (!hasPool() || getActiveTransaction()) return null
  return getPool().query
}

/** Encodes all UTF-16 code units so case, punctuation, and FTS shadow-table suffixes stay distinct. */
export function tables(name: string): { docs: string; fts: string } {
  const key = Buffer.from(name, 'utf16le').toString('hex')
  return { docs: `molecule_search_docs_${key}`, fts: `molecule_search_fts_${key}` }
}

/** Creates one pair of tables and their synchronization triggers in the same transaction. */
export async function createIndex(name: string, schema?: IndexSchema): Promise<void> {
  const cacheKey = poolCacheKey()
  if (cacheKey) {
    if (ensuredIndexes.get(cacheKey)?.has(name)) return
    const inFlight = pendingCreations.get(cacheKey)?.get(name)
    if (inFlight) return inFlight
  }

  const { docs, fts } = tables(name)
  // SQLite disallows bound parameters in trigger DDL. Embed only hex digits in this literal.
  const allowedFields = schema?.searchableFields
  const filter = allowedFields
    ? `AND field.key IN (SELECT value FROM json_each(CAST(X'${Buffer.from(JSON.stringify(allowedFields)).toString('hex')}' AS TEXT)))`
    : ''
  const content = `(SELECT coalesce(group_concat(part.value, ' '), '')
    FROM json_each(new.document) AS field,
         json_each(CASE WHEN field.type = 'array' THEN field.value ELSE json_array(field.atom) END) AS part
    WHERE field.type IN ('text', 'array') AND part.type = 'text' ${filter})`

  const run = withTransaction(async () => {
    await query(`CREATE TABLE IF NOT EXISTS ${docs} (
      rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
      document TEXT NOT NULL CHECK(json_type(document) = 'object'))`)
    await query(`CREATE VIRTUAL TABLE IF NOT EXISTS ${fts} USING fts5(content)`)
    await query(`CREATE TRIGGER IF NOT EXISTS ${docs}_insert AFTER INSERT ON ${docs} BEGIN
      INSERT INTO ${fts}(rowid, content) VALUES (new.rowid, ${content}); END`)
    await query(`CREATE TRIGGER IF NOT EXISTS ${docs}_update AFTER UPDATE OF document ON ${docs} BEGIN
      UPDATE ${fts} SET content = ${content} WHERE rowid = new.rowid; END`)
    await query(`CREATE TRIGGER IF NOT EXISTS ${docs}_delete AFTER DELETE ON ${docs} BEGIN
      DELETE FROM ${fts} WHERE rowid = old.rowid; END`)
  })

  if (!cacheKey) return run

  let pending = pendingCreations.get(cacheKey)
  if (!pending) {
    pending = new Map()
    pendingCreations.set(cacheKey, pending)
  }
  const tracked = run.then(
    () => {
      let ready = ensuredIndexes.get(cacheKey)
      if (!ready) {
        ready = new Set()
        ensuredIndexes.set(cacheKey, ready)
      }
      ready.add(name)
    },
    (error) => {
      throw error
    },
  )
  pending.set(name, tracked)
  try {
    await tracked
  } finally {
    if (pending.get(name) === tracked) pending.delete(name)
  }
}

/** Drops the source table (including its triggers) and the FTS table with its shadow tables. */
export async function deleteIndex(name: string): Promise<void> {
  const cacheKey = hasPool() ? getPool().query : null
  if (cacheKey) {
    ensuredIndexes.get(cacheKey)?.delete(name)
    pendingCreations.get(cacheKey)?.delete(name)
  }
  const { docs, fts } = tables(name)
  await withTransaction(async () => {
    await query(`DROP TABLE IF EXISTS ${docs}`)
    await query(`DROP TABLE IF EXISTS ${fts}`)
  })
}

/** Upserts the entire JSON document. The statement also updates the full-text index atomically. */
export async function index(
  name: string,
  id: string,
  document: Record<string, unknown>,
): Promise<void> {
  const { docs } = tables(name)
  await query(
    `INSERT INTO ${docs}(id, document) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET document = excluded.document`,
    [id, JSON.stringify(document)],
  )
}

/** Looks up a document using its unique external ID. */
export async function getDocument(
  name: string,
  id: string,
): Promise<Record<string, unknown> | null> {
  const { docs } = tables(name)
  const { rows } = await query<{ document: string }>(`SELECT document FROM ${docs} WHERE id = ?`, [
    id,
  ])
  return rows.length ? JSON.parse(rows[0].document) : null
}

/** Deletes all requested documents with one bound parameter, including large batches. */
export async function bulkDelete(name: string, ids: readonly string[]): Promise<void> {
  if (!ids.length) return
  const { docs } = tables(name)
  await query(`DELETE FROM ${docs} WHERE id IN (SELECT value FROM json_each(?))`, [
    JSON.stringify(ids),
  ])
}
