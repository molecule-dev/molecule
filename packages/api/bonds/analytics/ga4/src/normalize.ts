/**
 * Fits names and values to what the GA4 Measurement Protocol accepts.
 *
 * The collect endpoint answers 204 for every request and silently discards
 * what breaks its rules, so nothing downstream reports a bad name or value.
 * These functions apply the rules up front. Every limit and rule here was
 * checked against Google's validation server (2026-12): lengths are counted
 * in UTF-8 bytes, and letters and digits of any script are allowed in names.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import type { Ga4EventParams, Ga4Item, Ga4UserProperties, Ga4Value } from './types.js'

/** Longest event parameter value, in UTF-8 bytes, on a standard GA4 property (500 on Google Analytics 360). */
export const GA4_MAX_PARAM_VALUE_LENGTH = 100

/** Longest event or parameter name, in UTF-8 bytes. */
const MAX_NAME_LENGTH = 40
/** Most parameters one event may carry. */
const MAX_PARAMS = 25
/** The four `page_view` parameters GA4 allows 256 bytes for. */
const PAGE_PARAMS = new Set(['page_location', 'page_path', 'page_referrer', 'page_title'])
const MAX_PAGE_PARAM_VALUE_LENGTH = 256
const MAX_USER_PROPERTY_NAME_LENGTH = 24
const MAX_USER_PROPERTY_VALUE_LENGTH = 36
/** Most user properties one request may carry. */
export const GA4_MAX_USER_PROPERTIES = 25
/** Levels of nested objects flattened into `parent_child` names; deeper values are sent as JSON text. */
const MAX_DEPTH = 4

/** Prefixes GA4 reserves for its own parameter and user property names. */
const RESERVED_PREFIXES = ['firebase_', 'ga_', 'google_']

/**
 * Event names GA4 reserves, plus the three it accepts from app streams only
 * (`ad_impression`, `in_app_purchase`, `screen_view`): this bond sends to web streams.
 */
const RESERVED_EVENT_NAMES = new Set([
  'ad_activeview',
  'ad_click',
  'ad_exposure',
  'ad_impression',
  'ad_query',
  'ad_reward',
  'adunit_exposure',
  'app_clear_data',
  'app_exception',
  'app_install',
  'app_remove',
  'app_store_refund',
  'app_update',
  'app_upgrade',
  'dynamic_link_app_open',
  'dynamic_link_app_update',
  'dynamic_link_first_open',
  'error',
  'firebase_campaign',
  'firebase_in_app_message_action',
  'firebase_in_app_message_dismiss',
  'firebase_in_app_message_impression',
  'first_open',
  'first_visit',
  'in_app_purchase',
  'notification_dismiss',
  'notification_foreground',
  'notification_open',
  'notification_receive',
  'notification_send',
  'os_update',
  'screen_view',
  'session_start',
  'user_engagement',
])

const RESERVED_PARAM_NAMES = new Set(['firebase_conversion'])

const RESERVED_USER_PROPERTY_NAMES = new Set([
  'first_open_after_install',
  'first_open_time',
  'first_visit_time',
  'last_deep_link_referrer',
  'user_id',
])

/** How one kind of name (event, parameter, user property) is fitted. */
interface NameRules {
  maxLength: number
  /** Prepended (with `_`) to a name GA4 would refuse; used alone for an empty name. */
  prefix: string
  reservedNames: ReadonlySet<string>
  reservedPrefixes: readonly string[]
}

const EVENT_NAME_RULES: NameRules = {
  maxLength: MAX_NAME_LENGTH,
  prefix: 'event',
  reservedNames: RESERVED_EVENT_NAMES,
  reservedPrefixes: [],
}

const PARAM_NAME_RULES: NameRules = {
  maxLength: MAX_NAME_LENGTH,
  prefix: 'param',
  reservedNames: RESERVED_PARAM_NAMES,
  reservedPrefixes: RESERVED_PREFIXES,
}

const USER_PROPERTY_NAME_RULES: NameRules = {
  maxLength: MAX_USER_PROPERTY_NAME_LENGTH,
  prefix: 'prop',
  reservedNames: RESERVED_USER_PROPERTY_NAMES,
  reservedPrefixes: RESERVED_PREFIXES,
}

/**
 * Cuts text to a UTF-8 byte budget without splitting a character.
 *
 * @param text - The text.
 * @param maxBytes - The most bytes to keep.
 * @returns The text, or its longest prefix that fits.
 */
const truncateBytes = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text) <= maxBytes) return text
  let kept = ''
  let bytes = 0
  for (const character of text) {
    bytes += Buffer.byteLength(character)
    if (bytes > maxBytes) break
    kept += character
  }
  return kept
}

/**
 * Fits one name: every run of characters other than letters, digits and
 * underscores becomes `_`, leading and trailing underscores go, and a name GA4
 * would still refuse (reserved, or not starting with a letter) gets the prefix.
 *
 * @param raw - The name as the caller wrote it.
 * @param rules - The rules for this kind of name.
 * @returns A name GA4 accepts.
 */
const fitName = (raw: string, rules: NameRules): string => {
  const cleaned = String(raw)
    .replace(/[^\p{L}\p{N}_]+/gu, '_')
    .replace(/^_+|_+$/g, '')
  const name = truncateBytes(cleaned, rules.maxLength)
  if (name === '') return rules.prefix
  const accepted =
    /^\p{L}/u.test(name) &&
    !rules.reservedNames.has(name) &&
    !rules.reservedPrefixes.some((prefix) => name.startsWith(prefix))
  return accepted ? name : truncateBytes(`${rules.prefix}_${name}`, rules.maxLength)
}

/**
 * Whether a value is a plain `{ … }` object (not an array, Date, Error, Map, …).
 *
 * @param value - Any value.
 * @returns `true` for a plain object.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  Object.prototype.toString.call(value) === '[object Object]'

/**
 * JSON text of a value GA4 has no type for (an array, a deeply nested object).
 *
 * @param value - The value.
 * @returns The JSON text, or `undefined` when it cannot be serialized.
 */
const jsonText = (value: unknown): string | undefined => {
  try {
    return JSON.stringify(value, (_key, inner: unknown) =>
      typeof inner === 'bigint' ? inner.toString() : inner,
    )
  } catch (_error) {
    // A cycle or a throwing toJSON: the caller leaves this one value out.
    return undefined
  }
}

/**
 * Turns one value into something GA4 accepts, or `undefined` to leave it out.
 * GA4 refuses `null`, objects and arrays, and JSON cannot carry `NaN` or `Infinity`.
 *
 * @param value - The caller's value.
 * @param maxBytes - Longest string to send, in UTF-8 bytes.
 * @returns The value to send, or `undefined`.
 */
const toValue = (value: unknown, maxBytes: number): Ga4Value | undefined => {
  if (typeof value === 'string') return truncateBytes(value, maxBytes)
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'bigint') return truncateBytes(value.toString(), maxBytes)
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
  }
  if (value instanceof Error) return truncateBytes(value.message, maxBytes)
  if (typeof value !== 'object' || value === null) return undefined
  const text = jsonText(value)
  return text === undefined ? undefined : truncateBytes(text, maxBytes)
}

/**
 * Lists an object's leaves as `[name, value]` pairs, in order. Nested plain
 * objects become `parent_child` names down to {@link MAX_DEPTH} levels.
 *
 * @param input - The object to walk.
 * @param prefix - The name built so far.
 * @param depth - The current nesting level.
 * @returns One `[name, value]` pair per leaf.
 */
const leaves = (input: Record<string, unknown>, prefix = '', depth = 1): Array<[string, unknown]> =>
  Object.entries(input).flatMap(([key, value]): Array<[string, unknown]> => {
    const name = prefix ? `${prefix}_${key}` : key
    return isPlainObject(value) && depth < MAX_DEPTH
      ? leaves(value, name, depth + 1)
      : [[name, value]]
  })

/**
 * Fits an object's fields to one of GA4's name/value budgets.
 *
 * @param input - The caller's properties or traits.
 * @param rules - Name rules for the fields.
 * @param maxEntries - Most fields to keep (the first ones win).
 * @param maxBytesFor - Longest string value for a given fitted name.
 * @returns The fields to send, in the caller's order. When two names fit to
 *   the same one (`page-title` and `page_title`), the first keeps it.
 */
const fitFields = (
  input: Record<string, unknown>,
  rules: NameRules,
  maxEntries: number,
  maxBytesFor: (name: string) => number,
): Map<string, Ga4Value> => {
  const fields = new Map<string, Ga4Value>()
  for (const [rawName, rawValue] of leaves(input)) {
    const name = fitName(rawName, rules)
    if (fields.has(name) || fields.size >= maxEntries) continue
    const value = toValue(rawValue, maxBytesFor(name))
    if (value === undefined) continue
    fields.set(name, value)
  }
  return fields
}

/**
 * Fits the entries of an ecommerce `items` array: each plain object keeps its
 * fields with fitted names and values; anything else in the array is left out.
 *
 * @param items - The caller's `items` value.
 * @param maxBytes - Longest string value, in UTF-8 bytes.
 * @returns The items to send.
 */
const fitItems = (items: unknown[], maxBytes: number): Ga4Item[] =>
  items
    .filter(isPlainObject)
    .map((item) =>
      Object.fromEntries(
        fitFields(item, PARAM_NAME_RULES, Number.POSITIVE_INFINITY, () => maxBytes),
      ),
    )
    .filter((item) => Object.keys(item).length > 0)

/**
 * Turns an event name into one GA4 accepts.
 *
 * GA4 event names hold only letters, digits and underscores, start with a
 * letter and are at most 40 bytes long, so `order.placed` becomes
 * `order_placed` and `Signed Up!` becomes `Signed_Up`. A name GA4 reserves
 * (`error`, `session_start`, `screen_view`, …) or one that does not start with
 * a letter gets the prefix `event_` (`error` → `event_error`); an empty name
 * becomes `event`. Case is kept: GA4 event names are case-sensitive.
 *
 * @param name - The event name as tracked.
 * @returns The name GA4 receives.
 */
export function normalizeGa4EventName(name: string): string {
  return fitName(name, EVENT_NAME_RULES)
}

/**
 * Turns event properties into GA4 event parameters.
 *
 * - Names follow the same rules as event names (prefix `param_`; GA4 also
 *   reserves names starting with `ga_`, `google_` and `firebase_`).
 * - Values must be strings, finite numbers or booleans. `null`, `undefined`,
 *   `NaN` and `Infinity` are left out; a Date becomes its ISO string, an Error
 *   its message, a bigint its digits; a nested object is flattened
 *   (`{ plan: { name: 'pro' } }` → `plan_name`); an array is sent as JSON text.
 * - `items` is the one array GA4 accepts: an array of objects is kept for
 *   ecommerce events, with each item's fields fitted the same way.
 * - Strings longer than the limit are cut (100 bytes; 256 for
 *   `page_location`, `page_path`, `page_referrer` and `page_title` on a
 *   `page_view`), and only the first 25 parameters are kept.
 *
 * @param properties - The event's properties.
 * @param options - Limits that depend on the event and the GA4 property.
 * @param options.eventName - The normalized event name (unlocks the longer `page_view` values).
 * @param options.maxValueLength - Longest value in UTF-8 bytes (default 100; 500 for Google Analytics 360).
 * @returns The parameters GA4 receives.
 */
export function normalizeGa4Params(
  properties: Record<string, unknown> | undefined,
  options: { eventName?: string; maxValueLength?: number } = {},
): Ga4EventParams {
  const limit = options.maxValueLength
  const maxBytes = Math.max(
    1,
    limit !== undefined && Number.isFinite(limit) ? Math.floor(limit) : GA4_MAX_PARAM_VALUE_LENGTH,
  )
  const source = properties ?? {}
  // Only an ARRAY under `items` is the ecommerce list; any other value is an ordinary parameter.
  const items = Array.isArray(source.items) ? fitItems(source.items, maxBytes) : null
  const pageView = options.eventName === 'page_view'
  const fields = fitFields(
    items ? { ...source, items: undefined } : source,
    PARAM_NAME_RULES,
    // The item list takes one of the 25 parameter slots.
    items && items.length > 0 ? MAX_PARAMS - 1 : MAX_PARAMS,
    (name) =>
      pageView && PAGE_PARAMS.has(name)
        ? Math.max(maxBytes, MAX_PAGE_PARAM_VALUE_LENGTH)
        : maxBytes,
  )
  const params: Ga4EventParams = Object.fromEntries(fields)
  if (items && items.length > 0) params.items = items
  return params
}

/**
 * Turns identify traits into GA4 user properties (`{ plan: { value: 'pro' } }`).
 *
 * Names are at most 24 bytes and values at most 36 bytes; values follow the
 * same rules as event parameters, and only the first 25 properties are kept.
 * A name GA4 reserves (`user_id`, `first_visit_time`, a `ga_` / `google_` /
 * `firebase_` prefix, …) gets the prefix `prop_`.
 *
 * @param traits - The user's traits.
 * @returns The user properties GA4 receives.
 */
export function normalizeGa4UserProperties(
  traits: Record<string, unknown> | undefined,
): Ga4UserProperties {
  const fields = fitFields(
    traits ?? {},
    USER_PROPERTY_NAME_RULES,
    GA4_MAX_USER_PROPERTIES,
    () => MAX_USER_PROPERTY_VALUE_LENGTH,
  )
  return Object.fromEntries([...fields].map(([name, value]) => [name, { value }]))
}

/**
 * Turns any stable id into a GA4 `client_id`.
 *
 * GA4 expects `<number>.<number>` (what its own tag generates) or the full
 * `_ga` cookie value. Either of those is passed through untouched, so events
 * tracked with the browser's own client id join that browser's sessions. Any
 * other id (a user id, a UUID) is mapped to a stable `<number>.<number>`
 * derived from its SHA-256, so the same id always yields the same GA4 client.
 *
 * @param id - A GA4 client id, a `_ga` cookie value, or any other stable id.
 * @returns A `client_id` GA4 accepts.
 */
export function toGa4ClientId(id: string): string {
  const trimmed = String(id).trim()
  if (/^\d+\.\d+$/.test(trimmed) || /^GA\d+\.\d+\.\d+\.\d+$/.test(trimmed)) return trimmed
  const digest = createHash('sha256').update(trimmed).digest()
  const part = (offset: number): number => (digest.readUInt32BE(offset) % 2_147_483_647) + 1
  return `${part(0)}.${part(4)}`
}
