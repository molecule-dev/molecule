/**
 * Pure translations between molecule's vector-store types and Upstash
 * Vector's wire format: namespace names, metadata filter strings, similarity
 * functions, and stored vectors.
 *
 * @module
 */

import type { DistanceMetric, MetadataFilter, VectorRecord } from '@molecule/api-ai-vector-store'

import type { UpstashSimilarityFunction, UpstashVectorIndexInfo } from './types.js'

/**
 * Whether a value is a JSON object (non-null, not an array).
 *
 * @param value - The parsed value.
 * @returns `true` for a non-null, non-array object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
/**
 * Identifier grammar Upstash accepts on the left side of a filter operator
 * (`[a-zA-Z_][a-zA-Z_0-9.[\]#-]*`: nested `a.b`, array `a[0]` / `a[#-1]`).
 * Anything else is refused rather than interpolated into the filter string.
 */
const FILTER_FIELD_PATTERN = /^[a-zA-Z_][a-zA-Z_0-9.[\]#-]*$/

/**
 * Whether a string contains a control character (tab, newline, NUL, DEL…),
 * which Upstash refuses in namespace names.
 *
 * @param value - The string to check.
 * @returns `true` when any UTF-16 code unit is in U+0000–U+001F or is U+007F.
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Maps a molecule collection name to its Upstash namespace and validates it
 * against Upstash's namespace rules (the same rules its own SDK enforces).
 *
 * @param prefix - The configured namespace prefix.
 * @param collection - The molecule collection name.
 * @returns The namespace name (not yet percent-encoded).
 * @throws {TypeError} when the collection name is empty or not a valid Upstash namespace.
 */
export function toNamespace(prefix: string, collection: string): string {
  if (typeof collection !== 'string' || collection.length === 0) {
    throw new TypeError('Upstash Vector collection names must be non-empty strings.')
  }
  const namespace = `${prefix}${collection}`
  if (
    namespace === '.' ||
    namespace === '..' ||
    hasControlCharacter(namespace) ||
    /[/\\%]/.test(namespace)
  ) {
    throw new TypeError(
      `Invalid Upstash Vector collection "${collection}": namespace names cannot be "." or "..", ` +
        'or contain "/", "\\", "%" or control characters.',
    )
  }
  return namespace
}

/**
 * Builds the URL path for a namespaced command (`query/mol-docs`).
 *
 * @param command - The Upstash command (`upsert`, `query`, `fetch`, `delete`, `delete-namespace`).
 * @param namespace - The validated namespace name.
 * @returns The path with the namespace percent-encoded as one segment.
 */
export function namespacedPath(command: string, namespace: string): string {
  return `${command}/${encodeURIComponent(namespace)}`
}

/**
 * Renders one filter value as an Upstash filter literal.
 *
 * Strings are quoted with whichever quote character they do not contain.
 * Upstash documents no escape sequence, so a string holding both quote
 * characters, or a backslash, cannot be written safely and is refused — never
 * interpolated, since a broken literal could widen a tenant-scoping filter.
 *
 * @param field - The field the value belongs to (for error messages).
 * @param value - The literal value.
 * @returns The literal as it appears in the filter string.
 * @throws {TypeError} for non-finite numbers or strings that cannot be quoted safely.
 */
function toLiteral(field: string, value: string | number | boolean): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`Filter value for "${field}" must be a finite number.`)
    }
    return String(value)
  }
  if (typeof value !== 'string') {
    throw new TypeError(`Filter value for "${field}" must be a string, number or boolean.`)
  }
  if (value.includes('\\') || (value.includes("'") && value.includes('"'))) {
    throw new TypeError(
      `Filter value for "${field}" cannot be sent to Upstash Vector: it contains a backslash or both ` +
        'quote characters (\' and "), which its filter syntax cannot escape.',
    )
  }
  return value.includes("'") ? `"${value}"` : `'${value}'`
}

/**
 * Whether the filters can never match (an `in` filter with an empty list).
 * Upstash rejects `field IN ()`, and an empty `in` matches nothing anyway.
 *
 * @param filters - The molecule metadata filters.
 * @returns `true` when the AND of the filters is unsatisfiable.
 */
export function filterMatchesNothing(filters: MetadataFilter[] | undefined): boolean {
  return (filters ?? []).some((f) => f.operator === 'in' && f.value.length === 0)
}

/**
 * Compiles molecule metadata filters into Upstash's SQL-like filter string,
 * joined with `AND` (`userId = 'u1' AND year >= 2020`).
 *
 * @param filters - The molecule metadata filters (all must match).
 * @returns The filter string, or `undefined` when there are no filters.
 * @throws {TypeError} for a field outside Upstash's identifier grammar or a value that cannot be quoted safely.
 */
export function toUpstashFilter(filters: MetadataFilter[] | undefined): string | undefined {
  if (!filters || filters.length === 0) return undefined
  const conditions = filters.map((filter) => {
    const { field } = filter
    if (typeof field !== 'string' || !FILTER_FIELD_PATTERN.test(field)) {
      throw new TypeError(
        `Invalid filter field "${String(field)}": Upstash Vector fields start with a letter or "_" ` +
          'and contain only letters, digits, "_", "." (nesting) and [n] / [#-n] (array index).',
      )
    }
    switch (filter.operator) {
      case 'eq':
        return `${field} = ${toLiteral(field, filter.value)}`
      case 'ne':
        return `${field} != ${toLiteral(field, filter.value)}`
      case 'gt':
        return `${field} > ${toLiteral(field, filter.value)}`
      case 'gte':
        return `${field} >= ${toLiteral(field, filter.value)}`
      case 'lt':
        return `${field} < ${toLiteral(field, filter.value)}`
      case 'lte':
        return `${field} <= ${toLiteral(field, filter.value)}`
      case 'in':
        return `${field} IN (${filter.value.map((v) => toLiteral(field, v)).join(', ')})`
      default: {
        const unknown: never = filter
        throw new TypeError(
          `Unsupported filter operator "${String((unknown as { operator?: unknown }).operator)}".`,
        )
      }
    }
  })
  return conditions.join(' AND ')
}

/**
 * Converts an Upstash similarity function name to molecule's DistanceMetric.
 *
 * @param similarityFunction - Upstash's name (`COSINE`, `EUCLIDEAN`, `DOT_PRODUCT`).
 * @returns The molecule metric, or `undefined` for a name this bond does not know.
 */
export function fromUpstashSimilarity(similarityFunction: string): DistanceMetric | undefined {
  switch (similarityFunction.toUpperCase()) {
    case 'COSINE':
      return 'cosine'
    case 'EUCLIDEAN':
      return 'euclidean'
    case 'DOT_PRODUCT':
      return 'inner_product'
    default:
      return undefined
  }
}

/**
 * Converts a molecule DistanceMetric to Upstash's similarity function name.
 *
 * @param metric - The molecule metric.
 * @returns Upstash's name (`COSINE`, `EUCLIDEAN`, `DOT_PRODUCT`).
 */
export function toUpstashSimilarity(metric: DistanceMetric): UpstashSimilarityFunction {
  switch (metric) {
    case 'cosine':
      return 'COSINE'
    case 'euclidean':
      return 'EUCLIDEAN'
    case 'inner_product':
      return 'DOT_PRODUCT'
  }
}

/**
 * Narrows any successful command result (`"Success"`, `{ deleted: n }`) to an
 * acknowledgement; only a missing `result` counts as malformed.
 *
 * @param result - The raw `result` value.
 * @returns `true`, or `undefined` when the response had no `result`.
 */
export function parseAcknowledgement(result: unknown): true | undefined {
  return result === undefined ? undefined : true
}

/**
 * Narrows a `GET /info` result.
 *
 * @param result - The raw `result` value.
 * @returns The index info, or `undefined` when the shape is wrong.
 */
export function parseIndexInfo(result: unknown): UpstashVectorIndexInfo | undefined {
  if (!isRecord(result)) return undefined
  if (typeof result.dimension !== 'number' || typeof result.similarityFunction !== 'string') {
    return undefined
  }
  return {
    dimension: result.dimension,
    similarityFunction: result.similarityFunction,
    ...(typeof result.indexType === 'string' ? { indexType: result.indexType } : {}),
  }
}

/**
 * Narrows a `GET /list-namespaces` result.
 *
 * @param result - The raw `result` value.
 * @returns The namespace names, or `undefined` when the shape is wrong.
 */
export function parseNamespaces(result: unknown): string[] | undefined {
  if (!Array.isArray(result)) return undefined
  return result.filter((name): name is string => typeof name === 'string')
}

/**
 * Converts one stored Upstash vector (`{ id, vector, metadata, data }`) to a
 * molecule VectorRecord. Upstash's `data` field carries `content`.
 *
 * @param raw - One element of a `query` or `fetch` result.
 * @returns The record, or `undefined` when the element has no string `id`.
 */
export function toVectorRecord(raw: unknown): VectorRecord | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string') return undefined
  const embedding = Array.isArray(raw.vector)
    ? raw.vector.filter((n): n is number => typeof n === 'number')
    : []
  const metadata =
    isRecord(raw.metadata) && Object.keys(raw.metadata).length > 0 ? raw.metadata : undefined
  const content = typeof raw.data === 'string' ? raw.data : undefined
  return { id: raw.id, embedding, metadata, content }
}

/**
 * Narrows a `query` result to `[record, score]` pairs in Upstash's order
 * (highest score first).
 *
 * @param result - The raw `result` value.
 * @returns The scored records, or `undefined` when the shape is wrong.
 */
export function parseQueryMatches(
  result: unknown,
): { record: VectorRecord; score: number }[] | undefined {
  if (!Array.isArray(result)) return undefined
  const matches: { record: VectorRecord; score: number }[] = []
  for (const raw of result) {
    const record = toVectorRecord(raw)
    if (!record || !isRecord(raw) || typeof raw.score !== 'number') return undefined
    matches.push({ record, score: raw.score })
  }
  return matches
}

/**
 * Narrows a `fetch` result (one element per requested id, `null` for a
 * missing id) to the records that exist.
 *
 * @param result - The raw `result` value.
 * @returns The found records, or `undefined` when the shape is wrong.
 */
export function parseFetchedRecords(result: unknown): VectorRecord[] | undefined {
  if (!Array.isArray(result)) return undefined
  const records: VectorRecord[] = []
  for (const raw of result) {
    if (raw === null) continue
    const record = toVectorRecord(raw)
    if (!record) return undefined
    records.push(record)
  }
  return records
}
