/**
 * Translation between molecule's vector-store shapes and Qdrant's REST shapes:
 * distance metrics, score normalization, metadata filters, collection info,
 * and points.
 *
 * Internal module (not re-exported from the package barrel).
 *
 * @module
 */

import type { DistanceMetric, MetadataFilter, VectorRecord } from '@molecule/api-ai-vector-store'

import { isRecord } from './client.js'

/** Payload key holding the original molecule record id (Qdrant ids must be UUIDs). */
export const ID_KEY = '_mol_id'

/** Payload key holding the record's optional `content`. */
export const CONTENT_KEY = '_mol_content'

/** Qdrant's distance names. `Manhattan` only appears on collections made outside molecule. */
export type QdrantDistance = 'Cosine' | 'Euclid' | 'Dot' | 'Manhattan'

/** A single-vector collection's vector parameters. */
export interface CollectionVectors {
  /** Vector dimension. */
  size: number
  /** Distance the collection scores with. */
  distance: QdrantDistance
}

/** A Qdrant match clause. `any` takes only all-string or all-integer lists. */
type QdrantMatch = { value: string | number | boolean } | { any: string[] | number[] }

/** A Qdrant numeric range clause. */
interface QdrantRange {
  gt?: number
  gte?: number
  lt?: number
  lte?: number
}

/** One condition inside a Qdrant filter clause (a nested filter is a condition too). */
export type QdrantCondition =
  | { key: string; match: QdrantMatch }
  | { key: string; range: QdrantRange }
  | { is_empty: { key: string } }
  | QdrantFilter

/** A Qdrant filter: every `must`, at least one `should`, no `must_not` condition holds. */
export interface QdrantFilter {
  /** Conditions that must all hold. */
  must?: QdrantCondition[]
  /** Conditions of which at least one must hold. */
  should?: QdrantCondition[]
  /** Conditions none of which may hold. */
  must_not?: QdrantCondition[]
}

/** A point as returned by Qdrant's query and retrieve endpoints. */
export interface QdrantPoint {
  /** Qdrant point id (a UUID string for molecule-written points). */
  id: string | number
  /** Raw score (query results only). */
  score: number | undefined
  /** Point payload. */
  payload: Record<string, unknown> | undefined
  /** Stored vector (a number array for single-vector collections). */
  vector: unknown
}

/**
 * Converts a molecule distance metric to Qdrant's distance name.
 *
 * @param metric - Molecule distance metric.
 * @returns The Qdrant distance name.
 */
export function toQdrantDistance(metric: DistanceMetric): QdrantDistance {
  switch (metric) {
    case 'cosine':
      return 'Cosine'
    case 'euclidean':
      return 'Euclid'
    case 'inner_product':
      return 'Dot'
  }
}

/**
 * Normalizes a Qdrant score to a similarity where higher is more similar.
 * Cosine scores are already cosine similarity and dot scores the raw dot
 * product (both kept as-is, like the other vector-store bonds); Euclid and
 * Manhattan scores are distances, mapped onto (0, 1] as `1 / (1 + distance)`.
 *
 * @param score - Raw score from Qdrant.
 * @param distance - The collection's distance.
 * @returns The normalized similarity.
 */
export function normalizeScore(score: number, distance: QdrantDistance): number {
  switch (distance) {
    case 'Cosine':
    case 'Dot':
      return score
    case 'Euclid':
    case 'Manhattan':
      return 1 / (1 + score)
  }
}

/**
 * Whether a value is one of Qdrant's distance names.
 *
 * @param value - The value to test.
 * @returns `true` for `Cosine`, `Euclid`, `Dot` or `Manhattan`.
 */
const isQdrantDistance = (value: unknown): value is QdrantDistance =>
  value === 'Cosine' || value === 'Euclid' || value === 'Dot' || value === 'Manhattan'

/**
 * Reads one property of a JSON object.
 *
 * @param value - The parsed JSON value.
 * @param key - The property to read.
 * @returns The property, or `undefined` when `value` is not an object.
 */
export const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined

/**
 * Reads the vector parameters from a `GET /collections/{name}` response.
 *
 * @param data - The parsed response body.
 * @param qdrantName - The collection's name on the Qdrant side (for messages).
 * @returns The vector size and distance.
 * @throws {Error} when the collection uses named vectors or an unknown distance,
 * or the response is not collection info.
 */
export function parseCollectionVectors(data: unknown, qdrantName: string): CollectionVectors {
  const vectors = field(field(field(field(data, 'result'), 'config'), 'params'), 'vectors')
  const size = field(vectors, 'size')
  const distance = field(vectors, 'distance')
  if (typeof size === 'number') {
    if (isQdrantDistance(distance)) return { size, distance }
    throw new Error(
      `Qdrant collection "${qdrantName}" uses distance "${String(distance)}", which this provider does not support.`,
    )
  }
  if (isRecord(vectors)) {
    throw new Error(
      `Qdrant collection "${qdrantName}" uses named vectors; this provider reads and writes ` +
        'single unnamed-vector collections (the kind createCollection makes). Use a collection created by createCollection.',
    )
  }
  throw new Error(
    `Unexpected Qdrant response for collection "${qdrantName}": no vector parameters.`,
  )
}

/**
 * The Qdrant condition that holds when `key` equals `value`. Qdrant's `match`
 * takes strings, integers and booleans only, so a fractional number becomes a
 * closed range on that one value.
 *
 * @param key - Payload key.
 * @param value - Value to compare with.
 * @returns The condition.
 */
function equalsCondition(key: string, value: string | number | boolean): QdrantCondition {
  if (typeof value === 'number' && !Number.isInteger(value)) {
    return { key, range: { gte: value, lte: value } }
  }
  return { key, match: { value } }
}

/**
 * The conditions of an `in` filter, one per value kind: all strings in one
 * `match.any`, all integers in another, each fractional number as a range.
 *
 * @param key - Payload key.
 * @param values - Accepted values.
 * @returns One condition per value group (empty for an empty list).
 */
function inConditions(key: string, values: (string | number)[]): QdrantCondition[] {
  const strings = values.filter((v): v is string => typeof v === 'string')
  const numbers = values.filter((v): v is number => typeof v === 'number')
  const integers = numbers.filter((v) => Number.isInteger(v))
  const fractions = numbers.filter((v) => !Number.isInteger(v))
  const conditions: QdrantCondition[] = []
  if (strings.length > 0) conditions.push({ key, match: { any: strings } })
  if (integers.length > 0) conditions.push({ key, match: { any: integers } })
  for (const value of fractions) conditions.push({ key, range: { gte: value, lte: value } })
  return conditions
}

/**
 * Translates molecule metadata filters (all must hold) into a Qdrant filter,
 * with the same semantics as the in-memory bond: a record that lacks the
 * filtered field never matches — `ne` included — and an empty `in` list
 * matches nothing.
 *
 * @param filters - Molecule metadata filters (ANDed).
 * @returns The Qdrant filter, or `null` when the filters can match no record.
 * @throws {Error} on an operator outside the `MetadataFilter` union.
 */
export function buildQdrantFilter(filters: MetadataFilter[]): QdrantFilter | null {
  const must: QdrantCondition[] = []
  const mustNot: QdrantCondition[] = []

  for (const filter of filters) {
    const key = filter.field
    // Read before the switch narrows the filter to the operator it matched.
    const named: unknown = filter.operator
    switch (filter.operator) {
      case 'eq':
        must.push(equalsCondition(key, filter.value))
        break
      case 'ne':
        // Excluded when equal OR when the field is missing/null/empty — so only
        // records that HAVE the field with a different value match.
        mustNot.push(equalsCondition(key, filter.value), { is_empty: { key } })
        break
      case 'gt':
        must.push({ key, range: { gt: filter.value } })
        break
      case 'gte':
        must.push({ key, range: { gte: filter.value } })
        break
      case 'lt':
        must.push({ key, range: { lt: filter.value } })
        break
      case 'lte':
        must.push({ key, range: { lte: filter.value } })
        break
      case 'in': {
        const alternatives = inConditions(key, filter.value)
        if (alternatives.length === 0) return null
        must.push(alternatives.length === 1 ? alternatives[0] : { should: alternatives })
        break
      }
      default:
        // A filter that keeps every record is no filter: whatever it was meant to
        // keep out comes back. The types name every operator; a caller that casts
        // its own input can still send another.
        throw new Error(`Unsupported filter operator: "${String(named)}"`)
    }
  }

  const result: QdrantFilter = {}
  if (must.length > 0) result.must = must
  if (mustNot.length > 0) result.must_not = mustNot
  return result
}

/**
 * Narrows a parsed JSON array to Qdrant points, dropping entries without an id.
 *
 * @param value - The parsed array.
 * @returns The points, or `undefined` when `value` is not an array.
 */
export function parsePoints(value: unknown): QdrantPoint[] | undefined {
  if (!Array.isArray(value)) return undefined
  const points: QdrantPoint[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const id = entry.id
    if (typeof id !== 'string' && typeof id !== 'number') continue
    points.push({
      id,
      score: typeof entry.score === 'number' ? entry.score : undefined,
      payload: isRecord(entry.payload) ? entry.payload : undefined,
      vector: entry.vector,
    })
  }
  return points
}

/**
 * Whether a value is an array of numbers (a single unnamed vector).
 *
 * @param value - The value to test.
 * @returns `true` for a number array.
 */
const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((entry: unknown) => typeof entry === 'number')

/**
 * Converts a Qdrant point back into a molecule record: the id comes from the
 * `_mol_id` payload key (falling back to the Qdrant point id for points written
 * by other tools), `content` from `_mol_content`, and the remaining payload is
 * the metadata.
 *
 * @param point - The Qdrant point.
 * @returns The molecule vector record.
 */
export function toVectorRecord(point: QdrantPoint): VectorRecord {
  const metadata: Record<string, unknown> = { ...point.payload }
  const storedId = metadata[ID_KEY]
  const content = metadata[CONTENT_KEY]
  delete metadata[ID_KEY]
  delete metadata[CONTENT_KEY]

  const record: VectorRecord = {
    id: typeof storedId === 'string' ? storedId : String(point.id),
    embedding: isNumberArray(point.vector) ? point.vector : [],
  }
  if (Object.keys(metadata).length > 0) record.metadata = metadata
  if (typeof content === 'string') record.content = content
  return record
}
