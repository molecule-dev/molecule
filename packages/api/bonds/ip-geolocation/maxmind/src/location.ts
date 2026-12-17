/**
 * Maps a MaxMind GeoIP2 / GeoLite2 record to the core `IpGeoLocation`.
 *
 * @module
 */

import type { IpGeoLocation } from '@molecule/api-ip-geolocation'
import { normalizeGeoFields } from '@molecule/api-ip-geolocation'

import type { MaxMindAnswer } from './types.js'
import { isRecord } from './util.js'

/** The language every MaxMind `names` map falls back to. */
const FALLBACK_LOCALE = 'en'

/**
 * Reads a nested JSON object from a record.
 * @param record - The parent object.
 * @param key - The property name.
 * @returns The object, or `undefined` when the property is absent or not an object.
 */
const objectAt = (
  record: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined => {
  const value = record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined
  return isRecord(value) ? value : undefined
}

/**
 * Returns the first value that is a non-blank string.
 * @param values - The candidates, most preferred first.
 * @returns That string, or `undefined` when there is none.
 */
const firstText = (...values: unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim() !== '')

/**
 * Picks a name from a MaxMind `names` map (`{ en: 'Munich', de: 'München', … }`)
 * in the first preferred language it has, then English.
 * @param names - The `names` map.
 * @param locales - Preferred languages, most preferred first (matched case-insensitively).
 * @returns The name, or `undefined` when the map has none in any of those languages.
 */
export const localizedName = (names: unknown, locales: readonly string[]): string | undefined => {
  if (!isRecord(names)) return undefined
  const keys = Object.keys(names)
  for (const locale of [...locales, FALLBACK_LOCALE]) {
    const wanted = locale.toLowerCase()
    const key = keys.find((candidate) => candidate.toLowerCase() === wanted)
    const name = key === undefined ? undefined : firstText(names[key])
    if (name !== undefined) return name
  }
  return undefined
}

/**
 * Maps a MaxMind record to an `IpGeoLocation`.
 *
 * MaxMind fields map as `country.iso_code` → `countryCode` (plus the English
 * `country` name), the first (largest) `subdivisions[]` entry's name — or its
 * `iso_code` when it has no name — → `region`, `city.names` → `city`,
 * `postal.code` → `postalCode`, `location.latitude` / `location.longitude`,
 * `location.time_zone` → `timezone`, `traits.autonomous_system_number` →
 * `asn`, and `traits.autonomous_system_organization` (else
 * `traits.organization`, else `traits.isp`) → `org`. Names come from the
 * first of `locales` the record has, then English. Every value is validated
 * with the core's `normalizeGeoFields()`; a field the service or plan does not
 * provide, or that arrived malformed, is absent. `registered_country` and
 * `represented_country` are never used as the location.
 *
 * @param ip - The canonical address that was looked up (reported as `ip`).
 * @param record - MaxMind's JSON record for it.
 * @param locales - Preferred languages for `region` and `city`. Default `['en']`.
 * @returns The location, with `isBogon: false`.
 */
export const toIpGeoLocation = (
  ip: string,
  record: Record<string, unknown>,
  locales: readonly string[] = [FALLBACK_LOCALE],
): IpGeoLocation => {
  const country = objectAt(record, 'country')
  const subdivisions = Object.hasOwn(record, 'subdivisions') ? record.subdivisions : undefined
  const subdivision =
    Array.isArray(subdivisions) && isRecord(subdivisions[0]) ? subdivisions[0] : undefined
  const location = objectAt(record, 'location')
  const traits = objectAt(record, 'traits')

  return {
    ip,
    ...normalizeGeoFields({
      countryCode: country?.iso_code,
      region: localizedName(subdivision?.names, locales) ?? subdivision?.iso_code,
      city: localizedName(objectAt(record, 'city')?.names, locales),
      postalCode: objectAt(record, 'postal')?.code,
      latitude: location?.latitude,
      longitude: location?.longitude,
      timezone: location?.time_zone,
      asn: traits?.autonomous_system_number,
      org: firstText(traits?.autonomous_system_organization, traits?.organization, traits?.isp),
    }),
    isBogon: false,
  }
}

/**
 * Maps any `fetchMaxMind()` answer to an `IpGeoLocation`: a record through
 * `toIpGeoLocation()`, an address MaxMind has no data for to
 * `{ ip, isBogon: false }` (a public address with no known location), and an
 * address MaxMind reports as reserved to `{ ip, isBogon: true }`.
 *
 * @param ip - The canonical address that was looked up.
 * @param answer - MaxMind's answer.
 * @param locales - Preferred languages for `region` and `city`. Default `['en']`.
 * @returns The location.
 */
export const answerToIpGeoLocation = (
  ip: string,
  answer: MaxMindAnswer,
  locales: readonly string[] = [FALLBACK_LOCALE],
): IpGeoLocation => {
  if (answer.kind === 'reserved') return { ip, isBogon: true }
  if (answer.kind === 'not-found') return { ip, isBogon: false }
  return toIpGeoLocation(ip, answer.record, locales)
}
