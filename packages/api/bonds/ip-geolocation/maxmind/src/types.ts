/**
 * Types for the MaxMind IP geolocation bond.
 *
 * @module
 */

import type { IpGeolocationProvider } from '@molecule/api-ip-geolocation'

/**
 * A MaxMind GeoIP2 web service.
 *
 * - `'city'` — country, subdivision, city, postal code, coordinates, time zone
 *   and (on GeoIP2) network traits. The default.
 * - `'country'` — country and network traits only; cheaper per query.
 * - `'insights'` — everything `city` has plus risk and anonymizer traits.
 *   GeoIP2 only: GeoLite2 (`geolite.info`) has no Insights service.
 */
export type MaxMindEndpoint = 'city' | 'country' | 'insights'

/**
 * What a bogon address (private, loopback, reserved) resolves to. Either way
 * it is answered without spending a MaxMind query.
 *
 * - `'flag'` — `{ ip, isBogon: true }`: the caller can tell "no location
 *   exists for this address" apart from "not an address".
 * - `'null'` — `null`, like an input that is not an address.
 */
export type MaxMindBogonResult = 'flag' | 'null'

/**
 * In-memory cache settings. The cache holds MaxMind's answers only (never a
 * failure), keyed by service and canonical address, and is per provider
 * instance (per process).
 */
export interface MaxMindCacheOptions {
  /** The most addresses kept; the least recently used is evicted first. Default `10_000`. */
  maxEntries?: number
  /** How long an answer is reused, in milliseconds. Default one hour. */
  ttlMs?: number
}

/**
 * Options for `createProvider()`.
 */
export interface MaxMindProviderOptions {
  /** What a bogon address resolves to. Default `'flag'`. */
  bogons?: MaxMindBogonResult
  /** In-memory answer cache; `false` turns it off. Default 10,000 entries for one hour. */
  cache?: false | MaxMindCacheOptions
  /** How long one request may take, in milliseconds. Default `10_000`. */
  timeoutMs?: number
  /**
   * The web service to query. Default: `MAXMIND_ENDPOINT`, read on each
   * lookup, or `'city'` when that is unset.
   */
  endpoint?: MaxMindEndpoint
  /**
   * Preferred languages for the `region` and `city` names, most preferred
   * first, as MaxMind keys them (`'de'`, `'en'`, `'es'`, `'fr'`, `'ja'`,
   * `'pt-BR'`, `'ru'`, `'zh-CN'`; matched case-insensitively). English is
   * always the last fallback. Default `['en']`. `country` is always English
   * (see `@molecule/api-ip-geolocation`).
   */
  locales?: readonly string[]
}

/**
 * The MaxMind provider: the core interface plus cache control. It has no
 * `lookupBatch` because MaxMind's web services take one address per request:
 * `lookupIpBatch()` calls `lookup()` once per distinct address instead, and
 * cached, bogon and malformed addresses still cost nothing.
 */
export interface MaxMindProvider extends IpGeolocationProvider {
  /** Forgets every cached answer. */
  clearCache(): void
}

/**
 * Per-request options for the low-level `fetchMaxMind()` client.
 */
export interface MaxMindRequestOptions {
  /** The web service to query. Default: `MAXMIND_ENDPOINT`, or `'city'` when that is unset. */
  endpoint?: MaxMindEndpoint
  /** How long the request may take, in milliseconds. Default `10_000`. */
  timeoutMs?: number
}

/**
 * MaxMind's answer for one address.
 *
 * - `{ kind: 'record', record }` — the JSON record MaxMind returned
 *   (`{ city, continent, country, location, postal, subdivisions, traits, … }`).
 * - `{ kind: 'not-found' }` — a public address MaxMind has no data for
 *   (`IP_ADDRESS_NOT_FOUND`).
 * - `{ kind: 'reserved' }` — an address MaxMind classes as private or
 *   reserved (`IP_ADDRESS_RESERVED`).
 */
export type MaxMindAnswer =
  { kind: 'record'; record: Record<string, unknown> } | { kind: 'not-found' } | { kind: 'reserved' }

/**
 * The web service a request goes to, resolved from options and the
 * environment.
 */
export interface MaxMindService {
  /** The base URL without a trailing slash (e.g. `'https://geoip.maxmind.com'`). */
  baseUrl: string
  /** The web service queried. */
  endpoint: MaxMindEndpoint
}
