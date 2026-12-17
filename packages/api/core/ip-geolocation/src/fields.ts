/**
 * Field normalizers shared by every IP geolocation bond, so an
 * `IpGeoLocation` field means the same thing whichever bond produced it.
 *
 * @module
 */

import type { GeoFields, RawGeoFields } from './types.js'

/** The longest free-text field value kept (city, region, organization, postal code). */
const MAX_TEXT_LENGTH = 200

/**
 * Codes that sit in the ISO 3166-1 alpha-2 shape but name no country: `XX`
 * (Cloudflare and others: unknown) and `ZZ` (Unicode CLDR: unknown region).
 */
const NOT_A_COUNTRY: ReadonlySet<string> = new Set(['XX', 'ZZ'])

let regionNames: Intl.DisplayNames | undefined

/**
 * Normalizes a country code to uppercase ISO 3166-1 alpha-2.
 * @param value - The raw value (a vendor field, a header value).
 * @returns The two-letter code (e.g. `'US'`), or `undefined` when the value is
 *   not one — including placeholders such as `XX` (unknown) and `T1` (Tor).
 */
export const normalizeCountryCode = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const code = value.trim().toUpperCase()
  return /^[A-Z]{2}$/.test(code) && !NOT_A_COUNTRY.has(code) ? code : undefined
}

/**
 * Returns a country's English name from its ISO 3166-1 alpha-2 code, using
 * the runtime's own CLDR data (`Intl.DisplayNames`). To show the name in the
 * user's language instead, call
 * `new Intl.DisplayNames([locale], { type: 'region' }).of(countryCode)`.
 * @param code - The two-letter country code (any case).
 * @returns The English name (e.g. `'United States'`), or `undefined` for an
 *   unknown or malformed code.
 */
export const countryNameFromCode = (code: string): string | undefined => {
  const normalized = normalizeCountryCode(code)
  if (normalized === undefined) return undefined
  regionNames ??= new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' })
  return regionNames.of(normalized)
}

/**
 * Validates an IANA time zone identifier against the runtime's time zone
 * database. An identifier that fails here would throw a `RangeError` from
 * `Intl.DateTimeFormat` / `toLocaleString({ timeZone })` later, far from
 * where it entered.
 * @param value - The raw value (e.g. `'America/New_York'`).
 * @returns The identifier with the database's casing, or `undefined` when it
 *   is not a time zone the runtime knows.
 */
export const normalizeTimeZone = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const zone = value.trim()
  if (zone === '' || zone.length > 64) return undefined
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone
  } catch (_error) {
    // Intentional: a RangeError here means "not a time zone", which this
    // function reports as `undefined`.
    return undefined
  }
}

/**
 * Parses a latitude or longitude in decimal degrees.
 * @param value - A finite number, or a plain decimal string such as `'37.4056'`
 *   (no exponent, hex or empty string).
 * @param limit - The largest magnitude allowed: `90` for a latitude, `180` for a longitude.
 * @returns The coordinate, or `undefined` when it is malformed or out of range.
 */
export const normalizeCoordinate = (value: unknown, limit: 90 | 180): number | undefined => {
  let parsed: number
  if (typeof value === 'number') {
    parsed = value
  } else if (typeof value === 'string' && /^\s*[-+]?\d{1,3}(\.\d+)?\s*$/.test(value)) {
    parsed = Number(value)
  } else {
    return undefined
  }
  return Number.isFinite(parsed) && Math.abs(parsed) <= limit ? parsed : undefined
}

/**
 * Normalizes a free-text field: trimmed, non-empty, at most 200 characters.
 * @param value - The raw value.
 * @returns The text, or `undefined` when it is not a usable string.
 */
const normalizeText = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text !== '' && text.length <= MAX_TEXT_LENGTH ? text : undefined
}

/**
 * Normalizes an autonomous system number to the `AS`-prefixed form.
 * @param value - `15169`, `'15169'`, `'as15169'` or `'AS15169'`.
 * @returns The ASN (e.g. `'AS15169'`), or `undefined` when the value is not one.
 */
const normalizeAsn = (value: unknown): string | undefined => {
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text !== 'string') return undefined
  const match = /^\s*(?:AS)?(\d{1,10})\s*$/i.exec(text)
  return match ? `AS${match[1]}` : undefined
}

/**
 * Validates raw location fields and returns only the usable ones, so every
 * bond fills an `IpGeoLocation` the same way: the country code uppercased and
 * its English `country` name derived from it, latitude and longitude kept
 * only as an in-range PAIR, the time zone checked against the runtime's
 * database, the ASN `AS`-prefixed, and free text trimmed. A field that fails
 * its check is left out — never guessed.
 *
 * @param raw - The fields as the vendor or header reported them.
 * @returns The validated fields; `{}` when none is usable.
 */
export const normalizeGeoFields = (raw: RawGeoFields): GeoFields => {
  const countryCode = normalizeCountryCode(raw.countryCode)
  const country = countryCode === undefined ? undefined : countryNameFromCode(countryCode)
  const region = normalizeText(raw.region)
  const city = normalizeText(raw.city)
  const postalCode = normalizeText(raw.postalCode)
  const latitude = normalizeCoordinate(raw.latitude, 90)
  const longitude = normalizeCoordinate(raw.longitude, 180)
  const timezone = normalizeTimeZone(raw.timezone)
  const asn = normalizeAsn(raw.asn)
  const org = normalizeText(raw.org)
  return {
    ...(country === undefined ? {} : { country }),
    ...(countryCode === undefined ? {} : { countryCode }),
    ...(region === undefined ? {} : { region }),
    ...(city === undefined ? {} : { city }),
    ...(postalCode === undefined ? {} : { postalCode }),
    ...(latitude === undefined || longitude === undefined ? {} : { latitude, longitude }),
    ...(timezone === undefined ? {} : { timezone }),
    ...(asn === undefined ? {} : { asn }),
    ...(org === undefined ? {} : { org }),
  }
}
