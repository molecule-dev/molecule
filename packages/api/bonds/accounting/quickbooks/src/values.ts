/**
 * Small value helpers shared by the QuickBooks client and resource modules:
 * JSON shape checks, QuickBooks ids, the bond's typed ids, dates and money.
 *
 * @module
 */

/**
 * A QuickBooks entity id (`Id` of a Customer, Vendor, Invoice, Bill, Account
 * or Item) or a company `realmId`: ASCII digits only.
 */
const QUICKBOOKS_ID_FORMAT = /^\d{1,32}$/

/** A calendar date, `YYYY-MM-DD`. */
const CALENDAR_DATE_FORMAT = /^(\d{4})-(\d{2})-(\d{2})$/

/**
 * The kinds of record this bond hands out ids for. QuickBooks numbers each
 * entity separately (customer `58` and vendor `58` are different records),
 * so every id the bond returns names its kind: `'customer:58'`.
 */
export type QuickBooksIdKind = 'customer' | 'vendor' | 'invoice' | 'bill'

/** A typed id split into its kind and the QuickBooks `Id`. */
export interface QuickBooksTypedId<K extends QuickBooksIdKind = QuickBooksIdKind> {
  /** The record kind. */
  kind: K
  /** The QuickBooks `Id` (digits). */
  id: string
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether a value is a QuickBooks id or realm id: 1–32 ASCII digits.
 * @param value - The value to check.
 * @returns `true` for a digits-only string.
 */
export const isQuickBooksId = (value: unknown): value is string =>
  typeof value === 'string' && QUICKBOOKS_ID_FORMAT.test(value)

/**
 * Builds the id this bond hands out for a QuickBooks record.
 * @param kind - The record kind.
 * @param id - The QuickBooks `Id`.
 * @returns The typed id, e.g. `'customer:58'`.
 */
export const typedId = (kind: QuickBooksIdKind, id: string): string => `${kind}:${id}`

/**
 * Splits a typed id (`'customer:58'`) into its kind and QuickBooks `Id`.
 * @param value - The value to parse.
 * @param kinds - The kinds accepted here.
 * @returns The parts, or `undefined` when the value is not a typed id of an accepted kind.
 */
export const parseTypedId = <K extends QuickBooksIdKind>(
  value: unknown,
  kinds: readonly K[],
): QuickBooksTypedId<K> | undefined => {
  if (typeof value !== 'string') return undefined
  const separator = value.indexOf(':')
  if (separator < 0) return undefined
  const prefix = value.slice(0, separator)
  const kind = kinds.find((candidate) => candidate === prefix)
  const id = value.slice(separator + 1)
  return kind && isQuickBooksId(id) ? { kind, id } : undefined
}

/**
 * Reads a non-empty string property from a parsed body.
 * @param body - The parsed body.
 * @param key - The property to read.
 * @returns The string, or `undefined` when it is absent, empty or not a string.
 */
export const stringOf = (body: unknown, key: string): string | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads a finite number property from a parsed body. QuickBooks sends
 * amounts as JSON numbers.
 * @param body - The parsed body.
 * @param key - The property to read.
 * @returns The number, or `undefined` when it is absent or not a finite number.
 */
export const numberOf = (body: unknown, key: string): number | undefined => {
  if (!isRecord(body)) return undefined
  const value = body[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Reads the `value` of a QuickBooks reference (`{ value: '58', name: '…' }`).
 * @param body - The parsed body holding the reference.
 * @param key - The reference property (e.g. `CustomerRef`).
 * @returns The referenced value, or `undefined`.
 */
export const refValueOf = (body: unknown, key: string): string | undefined =>
  isRecord(body) ? stringOf(body[key], 'value') : undefined

/**
 * Whether a value is a real calendar date written `YYYY-MM-DD` (so
 * `'2026-02-30'` is not).
 * @param value - The value to check.
 * @returns `true` for a valid `YYYY-MM-DD` string.
 */
export const isCalendarDate = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  const match = CALENDAR_DATE_FORMAT.exec(value)
  if (!match) return false
  const [, year, month, day] = match.map(Number) as [number, number, number, number]
  const date = new Date(Date.UTC(year, month - 1, day))
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  )
}

/**
 * Whether a string holds a control character (U+0000–U+001F or U+007F) —
 * never valid in a QuickBooks name and never sent inside a query literal.
 * @param value - The string to check.
 * @returns `true` when it holds one.
 */
export const hasControlCharacter = (value: string): boolean => {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * Rounds an amount to cents, half away from zero, without binary floating
 * point drift (`1.005` → `1.01`, `0.1 * 3` → `0.3`). QuickBooks requires a
 * line's `Amount` to equal `Qty × UnitPrice` rounded to two decimals.
 * @param value - The amount in currency units.
 * @returns The amount rounded to two decimal places.
 */
export const roundToCents = (value: number): number => {
  // toPrecision(15) drops the binary noise (100.49999999999999 → 100.5)
  // before rounding, so half-cent amounts round the way a person expects.
  const cents = Math.round(Number((Math.abs(value) * 100).toPrecision(15)))
  const rounded = cents / 100
  return value < 0 && rounded !== 0 ? -rounded : rounded
}
