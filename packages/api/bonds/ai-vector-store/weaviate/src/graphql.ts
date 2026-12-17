/**
 * GraphQL literal serialization — the only way this bond builds a GraphQL
 * document.
 *
 * Internal module (not re-exported from the package barrel). Weaviate's
 * per-class GraphQL input types make variables impractical, so values are
 * written inline; every caller-supplied value goes through
 * {@link graphqlValue}, which writes strings as JSON string literals (a valid,
 * fully escaped GraphQL string), numbers only when finite, enums and names only
 * when they match the GraphQL name grammar, and refuses anything else. A
 * metadata value like `"x\"}) { secret }"` therefore stays inside its string
 * literal instead of changing the query.
 *
 * @module
 */

/** The GraphQL `Name` grammar: field names, argument names, enum values. */
const GRAPHQL_NAME = /^[_A-Za-z][_0-9A-Za-z]*$/

/**
 * Checks a string against the GraphQL name grammar before it is written bare
 * into a document.
 *
 * @param name - A class name, field name, argument name or enum value.
 * @returns The name, unchanged.
 * @throws {TypeError} when `name` is not a valid GraphQL name.
 */
export function graphqlName(name: string): string {
  if (!GRAPHQL_NAME.test(name)) {
    throw new TypeError(`Invalid GraphQL name ${JSON.stringify(name)}.`)
  }
  return name
}

/** A GraphQL enum value, written bare (e.g. the filter operator `Equal`). */
export class GraphQLEnum {
  /** The enum value, guaranteed to match the GraphQL name grammar. */
  readonly value: string

  /**
   * Wraps an enum value.
   *
   * @param value - The enum value.
   * @throws {TypeError} when `value` is not a valid GraphQL name.
   */
  constructor(value: string) {
    this.value = graphqlName(value)
  }
}

/** A value that can be written as a GraphQL input literal. */
export type GraphQLValue =
  string | number | boolean | GraphQLEnum | GraphQLValue[] | { [key: string]: GraphQLValue }

/**
 * Writes a value as a GraphQL input literal. Types are checked at runtime too,
 * so a value that only claims to be a string or number (a cast, untyped JSON)
 * is refused instead of being written raw.
 *
 * @param value - The value to write.
 * @returns The GraphQL literal.
 * @throws {TypeError} for a non-finite number, an invalid object key, or an unsupported type.
 */
export function graphqlValue(value: GraphQLValue): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError(`GraphQL numbers must be finite, got ${String(value)}.`)
    }
    return String(value)
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value instanceof GraphQLEnum) return value.value
  if (Array.isArray(value)) return `[${value.map(graphqlValue).join(', ')}]`
  if (typeof value !== 'object' || value === null) {
    throw new TypeError(`Unsupported GraphQL literal of type ${typeof value}.`)
  }
  const entries = Object.entries(value).map(
    ([key, entry]) => `${graphqlName(key)}: ${graphqlValue(entry)}`,
  )
  return `{${entries.join(', ')}}`
}

/**
 * Writes a GraphQL argument list, leaving out arguments whose value is `undefined`.
 *
 * @param args - Argument names mapped to their values.
 * @returns `(name: value, …)`, or an empty string when no argument has a value.
 */
export function graphqlArguments(args: Record<string, GraphQLValue | undefined>): string {
  const entries: string[] = []
  for (const [name, value] of Object.entries(args)) {
    if (value !== undefined) entries.push(`${graphqlName(name)}: ${graphqlValue(value)}`)
  }
  return entries.length === 0 ? '' : `(${entries.join(', ')})`
}
