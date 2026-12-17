/**
 * Metadata filters: molecule `MetadataFilter[]` → a Weaviate `where` filter,
 * plus an exact client-side re-check.
 *
 * Internal module (not re-exported from the package barrel). Semantics follow
 * the in-memory bond: every filter must pass (AND); a record without the
 * filtered key never matches, `ne` included; values compare strictly (`1` never
 * equals `'1'`); an empty `in` list matches nothing. Each comparison targets the
 * typed property for the filter value's type (`_mol_s_` / `_mol_n_` / `_mol_b_`),
 * and `ne` also requires the key in `_mol_keys`. Query results are re-checked
 * against the stored metadata, so a match is exact even where Weaviate's `field`
 * tokenization trims surrounding whitespace.
 *
 * @module
 */

import type { MetadataFilter } from '@molecule/api-ai-vector-store'

import { GraphQLEnum, type GraphQLValue } from './graphql.js'
import { KEYS_PROPERTY, metadataProperty, type ScalarType } from './mapping.js'

/** Weaviate's comparison operators used by this bond. */
export type WeaviateComparisonOperator =
  'Equal' | 'NotEqual' | 'GreaterThan' | 'GreaterThanEqual' | 'LessThan' | 'LessThanEqual'

/** A Weaviate `where` filter, as JSON (REST) or as a GraphQL literal. */
export type WeaviateWhere =
  | { operator: 'And' | 'Or'; operands: WeaviateWhere[] }
  | { operator: WeaviateComparisonOperator; path: string[]; valueText: string }
  | { operator: WeaviateComparisonOperator; path: string[]; valueNumber: number }
  | { operator: WeaviateComparisonOperator; path: string[]; valueBoolean: boolean }

/** The outcome of planning a `where` filter against a class's properties. */
export interface WherePlan {
  /** The filter to send, or `undefined` when there is nothing to filter on. */
  where: WeaviateWhere | undefined
  /** `true` when no record can match (an empty `in`, or a typed property no record has). */
  empty: boolean
  /** `true` when the plan relied on a property missing from the known schema. */
  missingProperties: boolean
}

/** Molecule comparison operators → Weaviate operators. */
const RANGE_OPERATORS = {
  gt: 'GreaterThan',
  gte: 'GreaterThanEqual',
  lt: 'LessThan',
  lte: 'LessThanEqual',
} as const

/**
 * The scalar type of a filter value, checked at runtime.
 *
 * @param value - The filter value.
 * @param field - The filtered field, for the message.
 * @returns The value's scalar type.
 * @throws {TypeError} for anything but a string, a finite number or a boolean.
 */
function scalarTypeOf(value: unknown, field: string): ScalarType {
  if (typeof value === 'string') return 'text'
  if (typeof value === 'boolean') return 'boolean'
  if (typeof value === 'number' && Number.isFinite(value)) return 'number'
  throw new TypeError(`Filter value for "${field}" must be a string, a finite number or a boolean.`)
}

/**
 * Builds one typed comparison.
 *
 * @param operator - The Weaviate operator.
 * @param property - The property to compare.
 * @param value - The value to compare with (its type picks the value field).
 * @returns The comparison.
 */
function comparison(
  operator: WeaviateComparisonOperator,
  property: string,
  value: string | number | boolean,
): WeaviateWhere {
  if (typeof value === 'string') return { operator, path: [property], valueText: value }
  if (typeof value === 'number') return { operator, path: [property], valueNumber: value }
  return { operator, path: [property], valueBoolean: value }
}

/**
 * Combines operands under one boolean operator.
 *
 * @param operator - `And` or `Or`.
 * @param operands - The operands.
 * @returns The single operand itself, or the combination.
 */
function combine(operator: 'And' | 'Or', operands: WeaviateWhere[]): WeaviateWhere {
  return operands.length === 1 ? operands[0] : { operator, operands }
}

/**
 * Plans the Weaviate `where` filter for a query.
 *
 * @param filters - The molecule metadata filters (all must pass).
 * @param properties - The class's known property names.
 * @returns The filter plan.
 * @throws {TypeError} for an unsupported operator, a non-string field or an invalid value.
 */
export function buildWhere(
  filters: readonly MetadataFilter[],
  properties: ReadonlySet<string>,
): WherePlan {
  const clauses: WeaviateWhere[] = []
  let empty = false
  let missingProperties = false

  /**
   * Resolves the typed property for a value, noting when it is missing.
   *
   * @param field - The metadata key.
   * @param value - The value whose type picks the property.
   * @returns The property name, or `undefined` when the class does not have it.
   */
  const propertyFor = (field: string, value: unknown): string | undefined => {
    const property = metadataProperty(field, scalarTypeOf(value, field))
    if (properties.has(property)) return property
    missingProperties = true
    return undefined
  }

  for (const filter of filters) {
    const { field } = filter
    if (typeof field !== 'string') throw new TypeError('Filter field must be a string.')
    // Read before the switch narrows the filter to the operator it matched.
    const named: unknown = filter.operator
    switch (filter.operator) {
      case 'eq': {
        const property = propertyFor(field, filter.value)
        if (property) clauses.push(comparison('Equal', property, filter.value))
        else empty = true
        break
      }
      case 'ne': {
        const present = comparison('Equal', KEYS_PROPERTY, field)
        const property = propertyFor(field, filter.value)
        clauses.push(
          property
            ? combine('And', [present, comparison('NotEqual', property, filter.value)])
            : present,
        )
        break
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        if (typeof filter.value !== 'number' || !Number.isFinite(filter.value)) {
          throw new TypeError(
            `Filter value for "${field}" (${filter.operator}) must be a finite number.`,
          )
        }
        const property = propertyFor(field, filter.value)
        if (property) {
          clauses.push(comparison(RANGE_OPERATORS[filter.operator], property, filter.value))
        } else {
          empty = true
        }
        break
      }
      case 'in': {
        if (!Array.isArray(filter.value)) {
          throw new TypeError(`Filter value for "${field}" (in) must be an array.`)
        }
        const operands: WeaviateWhere[] = []
        for (const candidate of new Set<string | number>(filter.value)) {
          const property = propertyFor(field, candidate)
          if (property) operands.push(comparison('Equal', property, candidate))
        }
        if (operands.length > 0) clauses.push(combine('Or', operands))
        else empty = true
        break
      }
      default:
        // A filter that keeps every record is no filter: whatever it was meant to
        // keep out would come back. The types name every operator; a caller that
        // casts past them gets an error, not every record.
        throw new Error(`Unsupported filter operator: "${String(named)}"`)
    }
  }

  return {
    where: empty || clauses.length === 0 ? undefined : combine('And', clauses),
    empty,
    missingProperties,
  }
}

/**
 * Tests whether stored metadata satisfies every filter — the exact semantics
 * of the in-memory bond, applied to Weaviate's results.
 *
 * @param metadata - The record's metadata.
 * @param filters - The filters that must all pass.
 * @returns `true` if the record passes every filter.
 */
export function passesFilters(
  metadata: Record<string, unknown> | undefined,
  filters: readonly MetadataFilter[],
): boolean {
  for (const filter of filters) {
    if (!metadata || !(filter.field in metadata)) return false
    const value = metadata[filter.field]
    switch (filter.operator) {
      case 'eq':
        if (value !== filter.value) return false
        break
      case 'ne':
        if (value === filter.value) return false
        break
      case 'gt':
        if (typeof value !== 'number' || value <= filter.value) return false
        break
      case 'gte':
        if (typeof value !== 'number' || value < filter.value) return false
        break
      case 'lt':
        if (typeof value !== 'number' || value >= filter.value) return false
        break
      case 'lte':
        if (typeof value !== 'number' || value > filter.value) return false
        break
      case 'in':
        if (!filter.value.some((candidate) => candidate === value)) return false
        break
    }
  }
  return true
}

/**
 * Builds the filter selecting objects by Weaviate object id.
 *
 * @param objectIds - The UUIDs to select (at least one).
 * @returns An `id` `Equal` filter, or an `Or` of them.
 */
export function objectIdsWhere(objectIds: readonly string[]): WeaviateWhere {
  return combine(
    'Or',
    objectIds.map((id) => comparison('Equal', 'id', id)),
  )
}

/**
 * Converts a `where` filter to its GraphQL literal form (operators become enums).
 *
 * @param where - The filter.
 * @returns The value to pass to `graphqlValue` / `graphqlArguments`.
 */
export function whereToGraphQL(where: WeaviateWhere): GraphQLValue {
  if ('operands' in where) {
    return {
      operator: new GraphQLEnum(where.operator),
      operands: where.operands.map(whereToGraphQL),
    }
  }
  const { operator, ...comparisonFields } = where
  return { operator: new GraphQLEnum(operator), ...comparisonFields }
}
