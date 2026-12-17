/**
 * Translation between molecule vector records and Weaviate classes/objects.
 *
 * Internal module (not re-exported from the package barrel). Every object
 * stores:
 * - `_mol_id` — the original record id (the object id is its UUIDv5);
 * - `_mol_content` — the record's `content`, when it has one;
 * - `_mol_metadata` — the record's whole `metadata` as JSON, so any key, value
 *   type and nesting round-trips exactly;
 * - `_mol_keys` — the top-level metadata keys present (for `ne` filters);
 * - one filterable property per top-level string/number/boolean metadata value,
 *   named by type and encoded key: `_mol_s_<key>` (text, `field` tokenization so
 *   `Equal` compares the whole value), `_mol_n_<key>` (number), `_mol_b_<key>`
 *   (boolean). Typing by name means a key may hold a string in one record and a
 *   number in another without a schema conflict.
 *
 * @module
 */

import type { DistanceMetric, VectorRecord, VectorRecordInput } from '@molecule/api-ai-vector-store'

import { field, isRecord } from './client.js'
import { encodeIdentifier } from './identifier.js'

/** Property holding the original molecule record id. */
export const ID_PROPERTY = '_mol_id'

/** Property holding the record's `content`. */
export const CONTENT_PROPERTY = '_mol_content'

/** Property holding the record's `metadata` as JSON. */
export const METADATA_PROPERTY = '_mol_metadata'

/** Property listing the record's top-level metadata keys. */
export const KEYS_PROPERTY = '_mol_keys'

/** The fields every GraphQL `Get` selects. */
export const RECORD_FIELDS = `${ID_PROPERTY} ${CONTENT_PROPERTY} ${METADATA_PROPERTY}`

/** The Weaviate data type of a filterable metadata property. */
export type ScalarType = 'text' | 'number' | 'boolean'

/** The one-letter tag naming each scalar type in a property name. */
const TYPE_TAG: Record<ScalarType, string> = { text: 's', number: 'n', boolean: 'b' }

/** A property definition as sent to `POST /v1/schema` or `POST /v1/schema/{class}/properties`. */
export interface PropertyDefinition {
  /** Property name. */
  name: string
  /** Weaviate data type, e.g. `['text']`. */
  dataType: string[]
  /** Text tokenization (`field` = the whole value is one token). */
  tokenization?: 'field' | 'word'
  /** Whether the property gets a filterable (roaring bitmap) index. */
  indexFilterable: boolean
  /** Whether the property gets a searchable (BM25) index. */
  indexSearchable: boolean
}

/** The properties every class this provider creates starts with. */
export const BASE_PROPERTIES: readonly PropertyDefinition[] = [
  {
    name: ID_PROPERTY,
    dataType: ['text'],
    tokenization: 'field',
    indexFilterable: true,
    indexSearchable: false,
  },
  {
    name: CONTENT_PROPERTY,
    dataType: ['text'],
    tokenization: 'word',
    indexFilterable: false,
    indexSearchable: true,
  },
  { name: METADATA_PROPERTY, dataType: ['text'], indexFilterable: false, indexSearchable: false },
  {
    name: KEYS_PROPERTY,
    dataType: ['text[]'],
    tokenization: 'field',
    indexFilterable: true,
    indexSearchable: false,
  },
]

/**
 * Returns the filterable property that holds a metadata key's values of one type.
 *
 * @param key - The top-level metadata key.
 * @param type - The value type.
 * @returns e.g. `_mol_s_userId` for string values of `userId`.
 */
export function metadataProperty(key: string, type: ScalarType): string {
  return `_mol_${TYPE_TAG[type]}_${encodeIdentifier(key)}`
}

/**
 * Builds the definition of a filterable metadata property.
 *
 * @param name - The property name (from {@link metadataProperty}).
 * @param type - The value type.
 * @returns The property definition (text uses `field` tokenization: exact whole-value match).
 */
export function scalarPropertyDefinition(name: string, type: ScalarType): PropertyDefinition {
  return type === 'text'
    ? {
        name,
        dataType: ['text'],
        tokenization: 'field',
        indexFilterable: true,
        indexSearchable: false,
      }
    : { name, dataType: [type], indexFilterable: true, indexSearchable: false }
}

/** The Weaviate distance a molecule metric maps to. */
export type WeaviateDistance = 'cosine' | 'dot' | 'l2-squared'

/**
 * Converts a molecule distance metric to Weaviate's distance name.
 *
 * @param metric - Molecule distance metric.
 * @returns `cosine`, `dot` (inner product) or `l2-squared` (euclidean).
 */
export function toWeaviateDistance(metric: DistanceMetric): WeaviateDistance {
  switch (metric) {
    case 'cosine':
      return 'cosine'
    case 'inner_product':
      return 'dot'
    case 'euclidean':
      return 'l2-squared'
  }
}

/**
 * Converts a Weaviate `_additional.distance` to a similarity score (higher is
 * more similar), on the same scale as the in-memory bond: cosine →
 * `1 - distance / 2` (Weaviate's cosine distance is `1 - cos`, so this is
 * `(cos + 1) / 2`, 0–1); dot → `-distance` (the raw dot product); l2-squared →
 * `1 / (1 + √distance)`; any other distance (`manhattan`, `hamming`) →
 * `1 / (1 + distance)`.
 *
 * @param distance - The distance Weaviate reported.
 * @param weaviateDistance - The class's distance name.
 * @returns The similarity score.
 */
export function normalizeScore(distance: number, weaviateDistance: string): number {
  switch (weaviateDistance) {
    case 'cosine':
      return 1 - distance / 2
    case 'dot':
      return -distance
    case 'l2-squared':
      return 1 / (1 + Math.sqrt(Math.max(0, distance)))
    default:
      return 1 / (1 + Math.max(0, distance))
  }
}

/** Matches the dimension this provider records in a class description. */
const DIMENSION_PATTERN = /\(dimension (\d+)\)$/

/**
 * Builds the class description. Weaviate does not fix a vector length when a
 * class is created, so the dimension is recorded here for `createCollection`'s
 * conflict check and `upsert`'s length check.
 *
 * @param collection - The molecule collection name.
 * @param dimension - The collection's vector dimension.
 * @returns e.g. `Molecule vector collection "docs" (dimension 1536)`.
 */
export function collectionDescription(collection: string, dimension: number): string {
  return `Molecule vector collection ${JSON.stringify(collection)} (dimension ${dimension})`
}

/** What the provider knows about one Weaviate class. */
export interface ClassInfo {
  /** The class's distance name (`cosine` when Weaviate reports none). */
  distance: string
  /** The dimension recorded in the description, when the provider created the class. */
  dimension: number | undefined
  /** The names of the class's properties. */
  properties: Set<string>
}

/**
 * Reads a class definition (`GET /v1/schema/{class}`).
 *
 * @param data - The parsed response body.
 * @returns The class info, or `undefined` when the body is not a class definition.
 */
export function parseClassInfo(data: unknown): ClassInfo | undefined {
  if (!isRecord(data) || typeof data.class !== 'string') return undefined
  const distance = field(data.vectorIndexConfig, 'distance')
  const match =
    typeof data.description === 'string' ? DIMENSION_PATTERN.exec(data.description) : null
  const names = Array.isArray(data.properties)
    ? data.properties
        .map((property: unknown) => field(property, 'name'))
        .filter((name): name is string => typeof name === 'string')
    : []
  return {
    distance: typeof distance === 'string' ? distance : 'cosine',
    dimension: match ? Number(match[1]) : undefined,
    properties: new Set(names),
  }
}

/** The properties of one Weaviate object, as written by this provider. */
export type ObjectProperties = Record<string, string | number | boolean | string[]>

/** A record translated to Weaviate object properties. */
export interface MappedRecord {
  /** The object's properties. */
  properties: ObjectProperties
  /** The filterable metadata properties the object uses, with their types. */
  scalars: Map<string, ScalarType>
}

/**
 * Translates a record into Weaviate object properties.
 *
 * @param record - The record to store.
 * @returns The object properties and the filterable properties they use.
 * @throws {TypeError} when a top-level metadata number is not finite (JSON cannot store it).
 */
export function toObjectProperties(record: VectorRecordInput): MappedRecord {
  const properties: ObjectProperties = { [ID_PROPERTY]: record.id }
  const scalars = new Map<string, ScalarType>()
  if (record.content !== undefined) properties[CONTENT_PROPERTY] = record.content

  const setScalar = (key: string, type: ScalarType, value: string | number | boolean): void => {
    const name = metadataProperty(key, type)
    scalars.set(name, type)
    properties[name] = value
  }

  if (record.metadata !== undefined) {
    const keys: string[] = []
    for (const [key, value] of Object.entries(record.metadata)) {
      if (value === undefined) continue
      keys.push(key)
      if (typeof value === 'string') {
        setScalar(key, 'text', value)
      } else if (typeof value === 'boolean') {
        setScalar(key, 'boolean', value)
      } else if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          throw new TypeError(
            `Metadata "${key}" of record "${record.id}" is ${String(value)}; Weaviate stores ` +
              'only finite numbers.',
          )
        }
        setScalar(key, 'number', value)
      }
    }
    properties[METADATA_PROPERTY] = JSON.stringify(record.metadata)
    properties[KEYS_PROPERTY] = keys
  }
  return { properties, scalars }
}

/**
 * Parses the stored metadata JSON.
 *
 * @param value - The `_mol_metadata` property value.
 * @returns The metadata object, or `undefined` when absent or not a JSON object.
 */
function parseMetadata(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : undefined
  } catch (_error) {
    // Intentional: a value another tool wrote that is not JSON carries no metadata.
    return undefined
  }
}

/**
 * Translates a GraphQL `Get` result object back into a molecule record. The id
 * is `_mol_id`, falling back to the Weaviate object id for objects written by
 * another tool.
 *
 * @param object - One entry of `data.Get.<Class>`.
 * @returns The record, or `undefined` when the entry has no id at all.
 */
export function toVectorRecord(object: unknown): VectorRecord | undefined {
  const additional = field(object, '_additional')
  const storedId = field(object, ID_PROPERTY)
  const objectId = field(additional, 'id')
  const id =
    typeof storedId === 'string' ? storedId : typeof objectId === 'string' ? objectId : undefined
  if (id === undefined) return undefined

  const vector = field(additional, 'vector')
  const content = field(object, CONTENT_PROPERTY)
  const metadata = parseMetadata(field(object, METADATA_PROPERTY))
  const record: VectorRecord = {
    id,
    embedding: Array.isArray(vector)
      ? vector.filter((value): value is number => typeof value === 'number')
      : [],
  }
  if (metadata !== undefined) record.metadata = metadata
  if (typeof content === 'string') record.content = content
  return record
}
