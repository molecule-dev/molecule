/**
 * MaxMind provider implementation.
 *
 * @module
 */

import type { IpGeoLocation } from '@molecule/api-ip-geolocation'
import { isBogonIp, normalizeIp } from '@molecule/api-ip-geolocation'

import { LruTtlCache } from './cache.js'
import {
  assertMaxMindEndpoint,
  fetchMaxMind,
  MAXMIND_TIMEOUT_MS,
  requireMaxMindCredentials,
  resolveMaxMindService,
} from './client.js'
import { answerToIpGeoLocation } from './location.js'
import type { MaxMindEndpoint, MaxMindProvider, MaxMindProviderOptions } from './types.js'
import { resolveTimeout } from './util.js'

/** Default number of addresses the in-memory cache keeps. */
export const MAXMIND_DEFAULT_CACHE_MAX_ENTRIES = 10_000

/** Default time an answer is reused from the in-memory cache: one hour, in milliseconds. */
export const MAXMIND_DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000

/**
 * Validates the `locales` option.
 * @param locales - The preferred languages, or `undefined` for English only.
 * @returns The languages, trimmed.
 * @throws {RangeError} When an entry is not a non-blank string.
 */
const resolveLocales = (locales: readonly string[] | undefined): readonly string[] => {
  if (locales === undefined) return []
  return locales.map((locale) => {
    if (typeof locale !== 'string' || locale.trim() === '') {
      throw new RangeError(`locales must be non-blank language tags, got ${JSON.stringify(locale)}`)
    }
    return locale.trim()
  })
}

/**
 * Creates a MaxMind provider with its own cache and settings. The exported
 * `provider` is `createProvider()` with the defaults; call this for a
 * different bogon policy, cache size, timeout, web service or name language.
 *
 * Every lookup — even for an address answered locally — first checks the
 * whole configuration (`MAXMIND_ACCOUNT_ID`, `MAXMIND_LICENSE_KEY`,
 * `MAXMIND_ENDPOINT`, `MAXMIND_BASE_URL`), so a missing or malformed setting
 * fails in development (where every address is a loopback bogon), not first
 * in production.
 *
 * @param options - Bogon policy, cache settings, timeout, endpoint and name languages.
 * @returns The provider, ready for `setProvider()`.
 * @throws {RangeError} When an option is out of range.
 */
export const createProvider = (options: MaxMindProviderOptions = {}): MaxMindProvider => {
  const timeoutMs = resolveTimeout(options.timeoutMs, MAXMIND_TIMEOUT_MS)
  if (options.endpoint !== undefined) assertMaxMindEndpoint(options.endpoint)
  const locales = resolveLocales(options.locales)
  const cache =
    options.cache === false
      ? undefined
      : new LruTtlCache<IpGeoLocation>(
          options.cache?.maxEntries ?? MAXMIND_DEFAULT_CACHE_MAX_ENTRIES,
          options.cache?.ttlMs ?? MAXMIND_DEFAULT_CACHE_TTL_MS,
        )
  /** Requests in flight by cache key, so concurrent lookups of one address share a request. */
  const inFlight = new Map<string, Promise<IpGeoLocation>>()

  /**
   * Applies the bogon policy and returns a copy the caller may mutate freely.
   * @param location - A location (cached, fetched or built locally).
   * @returns What the provider resolves for it.
   */
  const resolveLocation = (location: IpGeoLocation): IpGeoLocation | null =>
    location.isBogon && options.bogons === 'null' ? null : { ...location }

  /**
   * Fetches one address, joining an identical request already in flight.
   * @param key - The cache key (service and address).
   * @param ip - The canonical public address.
   * @param endpoint - The web service to query.
   * @returns The location MaxMind reported.
   */
  const fetchOne = (key: string, ip: string, endpoint: MaxMindEndpoint): Promise<IpGeoLocation> => {
    let pending = inFlight.get(key)
    if (pending === undefined) {
      pending = fetchMaxMind(ip, { endpoint, timeoutMs })
        .then((answer) => {
          const location = answerToIpGeoLocation(ip, answer, locales)
          cache?.set(key, location)
          return location
        })
        .finally(() => {
          inFlight.delete(key)
        })
      inFlight.set(key, pending)
    }
    return pending
  }

  return {
    name: 'maxmind',

    async lookup(input: string): Promise<IpGeoLocation | null> {
      requireMaxMindCredentials()
      const service = resolveMaxMindService(options.endpoint)

      const ip = normalizeIp(input)
      if (ip === undefined) return null
      if (isBogonIp(ip)) return resolveLocation({ ip, isBogon: true })

      // Keyed by service too: a `country` answer must not be served for `city`
      // after MAXMIND_ENDPOINT or MAXMIND_BASE_URL changes.
      const key = `${service.endpoint} ${service.baseUrl} ${ip}`
      const cached = cache?.get(key)
      if (cached !== undefined) return resolveLocation(cached)
      return resolveLocation(await fetchOne(key, ip, service.endpoint))
    },

    clearCache(): void {
      cache?.clear()
    },
  }
}

/**
 * The MaxMind provider with default settings: the `MAXMIND_ENDPOINT` service
 * (`city` when unset), bogons resolve `{ ip, isBogon: true }`, names are
 * English, answers are cached (10,000 addresses, one hour), and requests time
 * out after 10 s.
 */
export const provider: MaxMindProvider = createProvider()
