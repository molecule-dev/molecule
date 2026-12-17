/**
 * Builds the scrubbed JSON body of one Plausible event.
 *
 * @module
 */

import { snapshotAnalyticsSdkUrls } from '@molecule/app-analytics'

import type {
  PlausibleEventInput,
  PlausibleEventPayload,
  PlausiblePropValue,
  PlausibleRevenue,
} from './types.js'

/** Name of the event Plausible counts as a page view. Every other name is a custom event. */
export const PLAUSIBLE_PAGEVIEW_EVENT = 'pageview'

/** How many custom properties Plausible keeps on one event. */
export const PLAUSIBLE_MAX_PROPS = 30

/** Longest custom property name in UTF-8 bytes. Plausible rejects the whole event above it. */
export const PLAUSIBLE_MAX_PROP_KEY_BYTES = 300

/** Longest custom property value in UTF-8 bytes. Plausible rejects the whole event above it. */
export const PLAUSIBLE_MAX_PROP_VALUE_BYTES = 2000

/** Longest page URL in UTF-8 bytes. Plausible rejects the whole event above it. */
export const PLAUSIBLE_MAX_URL_BYTES = 2000

const encoder = new TextEncoder()

/**
 * Measures text the way Plausible's limits do.
 * @param text - The text to measure.
 * @returns Its length in UTF-8 bytes.
 */
const byteLength = (text: string): number => encoder.encode(text).length

/**
 * Cuts text to a byte limit without splitting a character.
 * @param text - The text to cut.
 * @param limit - The most UTF-8 bytes to keep.
 * @returns The text, or its longest prefix that fits.
 */
const truncateBytes = (text: string, limit: number): string => {
  if (byteLength(text) <= limit) return text
  let kept = ''
  let size = 0
  for (const character of text) {
    size += byteLength(character)
    if (size > limit) break
    kept += character
  }
  return kept
}

/**
 * Removes what a URL must never carry to an analytics service: its userinfo, its fragment
 * (unless the site routes by fragment) and the value of every credential-named parameter.
 * @param raw - The URL as the browser or the caller gave it.
 * @param keepFragment - Keep the fragment, for hash-based routing.
 * @returns The scrubbed URL.
 */
const sanitizeUrl = (raw: string, keepFragment: boolean): string => {
  let text = raw
  try {
    const url = new URL(raw)
    url.username = ''
    url.password = ''
    if (!keepFragment) url.hash = ''
    text = url.href
  } catch (_error) {
    // Intentional: a value that is not an absolute URL has no userinfo to remove, and the
    // credential scrub below works on any text.
    if (!keepFragment) text = raw.split('#', 1)[0]
  }
  return snapshotAnalyticsSdkUrls(text)
}

/**
 * Fits a page URL under Plausible's limit by dropping its query string, the part that makes a
 * URL that long. A fragment (kept only for hash-based routing) is the page itself, so it stays;
 * only its own query string goes when the URL is still too long. A path that is still too long
 * is sent as it is and Plausible rejects the event.
 * @param url - The scrubbed URL.
 * @returns The URL, without its query strings when it was over the limit.
 */
const fitUrl = (url: string): string => {
  if (byteLength(url) <= PLAUSIBLE_MAX_URL_BYTES) return url
  const hashIndex = url.indexOf('#')
  const base = (hashIndex === -1 ? url : url.slice(0, hashIndex)).split('?', 1)[0]
  const fragment = hashIndex === -1 ? '' : url.slice(hashIndex)
  const withFragment = `${base}${fragment}`
  if (byteLength(withFragment) <= PLAUSIBLE_MAX_URL_BYTES) return withFragment
  return `${base}${fragment.split('?', 1)[0]}`
}

/** An ISO 4217 code: three letters. */
const CURRENCY_CODE = /^[A-Z]{3}$/

/** A decimal amount written as text: `49`, `49.99`, `-5.5`. */
const DECIMAL_AMOUNT = /^-?\d+(\.\d+)?$/

/**
 * Checks revenue the way Plausible's revenue goals read it: an ISO 4217 currency code and a finite
 * amount, as a number or a decimal string. Plausible records an event with invalid revenue but
 * discards the revenue, so it is left out here instead of being sent to no effect.
 *
 * @param revenue - The revenue to check; any value is accepted.
 * @returns The revenue with its currency code upper-cased and its amount trimmed, or `undefined`
 * when the currency or the amount is not valid.
 */
export const toRevenue = (revenue: unknown): PlausibleRevenue | undefined => {
  if (revenue === null || typeof revenue !== 'object') return undefined
  const currency: unknown = Reflect.get(revenue, 'currency')
  const amount: unknown = Reflect.get(revenue, 'amount')
  if (typeof currency !== 'string') return undefined
  const code = currency.trim().toUpperCase()
  if (!CURRENCY_CODE.test(code)) return undefined
  if (typeof amount === 'number') {
    return Number.isFinite(amount) ? { currency: code, amount } : undefined
  }
  if (typeof amount !== 'string' || !DECIMAL_AMOUNT.test(amount.trim())) return undefined
  return { currency: code, amount: amount.trim() }
}

/**
 * Cleans a domain the way Plausible cleans one when the site is added: the `http://` or
 * `https://` prefix and trailing slashes are removed and letters are lower-cased
 * (`https://Example.com/` becomes `example.com`). Plausible answers `202` for an event whose
 * domain names no site and then drops it, so a domain copied with its scheme would lose every
 * event. Each entry of a comma-separated list is cleaned the same way, and blank entries are
 * removed. Non-ASCII letters are kept as they are (`münchen.de`), as Plausible stores them.
 *
 * @param domain - The domain, or a comma-separated list of domains, as configured.
 * @returns The cleaned domain list, or an empty string when nothing usable is left.
 */
export const normalizeDomain = (domain: string): string =>
  domain
    .split(',')
    .map((entry) =>
      entry
        .trim()
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '')
        .toLowerCase(),
    )
    .filter((entry) => entry !== '')
    .join(',')

/**
 * Writes a nested property value as JSON text.
 * @param value - The scrubbed object or array.
 * @returns Its JSON text, or `undefined` when JSON cannot express it.
 */
const toJsonText = (value: unknown): string | undefined => {
  try {
    const text: unknown = JSON.stringify(value)
    return typeof text === 'string' ? text : undefined
  } catch (_error) {
    // Intentional: a value JSON cannot express (a reference cycle) is left out, so one odd
    // property never costs the whole event.
    return undefined
  }
}

/**
 * Turns one property value into a scalar Plausible stores. Plausible discards objects, arrays
 * and blank values, so a nested value is sent as JSON text and a blank one is left out.
 * @param value - The scrubbed property value.
 * @returns The scalar to send, or `undefined` to leave the property out.
 */
const toPropValue = (value: unknown): PlausiblePropValue | undefined => {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  const text = typeof value === 'string' ? value : toJsonText(value)
  if (text === undefined || text.trim() === '') return undefined
  return truncateBytes(text, PLAUSIBLE_MAX_PROP_VALUE_BYTES)
}

/**
 * The identity fields of the core analytics interface (`userId`, `anonymousId`, `email`), in any
 * letter case and with or without separators. Plausible's data policy forbids personal data, and
 * core auto-tracking adds `userId` to its sign-in events.
 */
const IDENTITY_PROPS = new Set(['userid', 'anonymousid', 'email'])

/**
 * Whether a property name is one of the core interface's identity fields.
 * @param name - The property name.
 * @returns `true` for `userId`, `user_id`, `anonymousId`, `email` and their spellings.
 */
const isIdentityProp = (name: string): boolean =>
  IDENTITY_PROPS.has(name.toLowerCase().replace(/[^a-z\d]/g, ''))

/**
 * Fits custom properties into what Plausible accepts: scalar values, the first
 * {@link PLAUSIBLE_MAX_PROPS} of them, names and values within their byte limits, and none of the
 * identity fields.
 * @param properties - The scrubbed properties.
 * @returns The properties to send, or `undefined` when none is left.
 */
const toProps = (
  properties: Record<string, unknown> | undefined,
): Record<string, PlausiblePropValue> | undefined => {
  if (!properties) return undefined
  const kept: Array<[string, PlausiblePropValue]> = []
  for (const [name, raw] of Object.entries(properties)) {
    if (kept.length >= PLAUSIBLE_MAX_PROPS) break
    if (name.trim() === '' || byteLength(name) > PLAUSIBLE_MAX_PROP_KEY_BYTES) continue
    if (isIdentityProp(name)) continue
    const value = toPropValue(raw)
    if (value !== undefined) kept.push([name, value])
  }
  return kept.length > 0 ? Object.fromEntries(kept) : undefined
}

/**
 * Builds the JSON body of one event for Plausible's `POST /api/event`. Everything is scrubbed
 * first: credential-named properties and URL parameters (`token`, `password`, `code`, `key`,
 * `session`, ...) become `[REDACTED]`, URL userinfo is removed, and the URL fragment is removed
 * unless `hashMode` is set. Top-level properties named after the core interface's identity fields
 * (`userId`, `anonymousId`, `email`, in any letter case, with or without `_` or `-`) are left out,
 * because Plausible's data policy forbids personal data. Properties are then fitted to
 * Plausible's limits, because one property over a limit makes Plausible reject the whole event:
 * nested values are sent as JSON text, blank ones are left out, values are cut to
 * {@link PLAUSIBLE_MAX_PROP_VALUE_BYTES}, and only the first {@link PLAUSIBLE_MAX_PROPS} are
 * kept. A URL over
 * {@link PLAUSIBLE_MAX_URL_BYTES} loses its query string. Revenue is checked with
 * {@link toRevenue} and left out when it is not valid.
 *
 * @param input - The event name, page URL, site domain and optional referrer, properties and
 * revenue.
 * @returns The payload to send with `sendEvent`.
 */
export const buildEventPayload = (input: PlausibleEventInput): PlausibleEventPayload => {
  // One data-only capture of what the caller supplied: `p` is application data at every depth,
  // so no property name is treated as an SDK identifier.
  const captured = snapshotAnalyticsSdkUrls({ n: input.name, p: input.properties })
  const payload: PlausibleEventPayload = {
    n: captured.n,
    u: fitUrl(sanitizeUrl(input.url, input.hashMode === true)),
    d: input.domain,
    r: input.referrer ? sanitizeUrl(input.referrer, false) : null,
  }
  const props = toProps(captured.p)
  if (props) payload.p = props
  if (input.hashMode) payload.h = 1
  const revenue = toRevenue(input.revenue)
  if (revenue) payload.$ = revenue
  return payload
}
