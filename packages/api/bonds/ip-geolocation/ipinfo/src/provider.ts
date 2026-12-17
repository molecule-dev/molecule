/**
 * IPinfo provider implementation.
 *
 * @module
 */

import type { IpGeoLocation } from '@molecule/api-ip-geolocation'
import { isBogonIp, normalizeIp } from '@molecule/api-ip-geolocation'

import { LruTtlCache } from './cache.js'
import {
  fetchIpinfo,
  fetchIpinfoBatch,
  IPINFO_BATCH_LIMIT,
  IPINFO_BATCH_TIMEOUT_MS,
  IPINFO_TIMEOUT_MS,
  requireIpinfoToken,
} from './client.js'
import { toIpGeoLocation } from './location.js'
import type { IpinfoProvider, IpinfoProviderOptions } from './types.js'
import { resolveTimeout } from './util.js'

/** Default number of addresses the in-memory cache keeps. */
export const IPINFO_DEFAULT_CACHE_MAX_ENTRIES = 10_000

/** Default time an answer is reused from the in-memory cache: one hour, in milliseconds. */
export const IPINFO_DEFAULT_CACHE_TTL_MS = 60 * 60 * 1000

/**
 * Creates an IPinfo provider with its own cache and settings. The exported
 * `provider` is `createProvider()` with the defaults; call this for a
 * different bogon policy, cache size or timeout.
 *
 * Every call — even for an address answered locally — first checks that
 * `IPINFO_TOKEN` is set, so a missing token fails in development (where every
 * address is a loopback bogon), not first in production.
 *
 * @param options - Bogon policy, cache settings and timeouts.
 * @returns The provider, ready for `setProvider()`.
 * @throws {RangeError} When a cache size or timeout option is out of range.
 */
export const createProvider = (options: IpinfoProviderOptions = {}): IpinfoProvider => {
  const timeoutMs = resolveTimeout(options.timeoutMs, IPINFO_TIMEOUT_MS)
  const batchTimeoutMs = resolveTimeout(options.batchTimeoutMs, IPINFO_BATCH_TIMEOUT_MS)
  const cache =
    options.cache === false
      ? undefined
      : new LruTtlCache<IpGeoLocation>(
          options.cache?.maxEntries ?? IPINFO_DEFAULT_CACHE_MAX_ENTRIES,
          options.cache?.ttlMs ?? IPINFO_DEFAULT_CACHE_TTL_MS,
        )
  /** Single-address requests in flight, so concurrent lookups of one address share a request. */
  const inFlight = new Map<string, Promise<IpGeoLocation>>()

  /**
   * Applies the bogon policy and returns a copy the caller may mutate freely.
   * @param location - A location (cached, fetched or built locally).
   * @returns What the provider resolves for it.
   */
  const resolveLocation = (location: IpGeoLocation): IpGeoLocation | null =>
    location.isBogon && options.bogons === 'null' ? null : { ...location }

  /**
   * Answers an address without a request when possible.
   * @param input - The caller's value.
   * @returns `{ done: true, value }` when answered locally, else the canonical address to fetch.
   */
  const answerLocally = (
    input: string,
  ): { done: true; value: IpGeoLocation | null } | { done: false; ip: string } => {
    const ip = normalizeIp(input)
    if (ip === undefined) return { done: true, value: null }
    if (isBogonIp(ip)) return { done: true, value: resolveLocation({ ip, isBogon: true }) }
    const cached = cache?.get(ip)
    if (cached !== undefined) return { done: true, value: resolveLocation(cached) }
    return { done: false, ip }
  }

  /**
   * Fetches one address, joining an identical request already in flight.
   * @param ip - The canonical public address.
   * @returns The location IPinfo reported.
   */
  const fetchOne = (ip: string): Promise<IpGeoLocation> => {
    let pending = inFlight.get(ip)
    if (pending === undefined) {
      pending = fetchIpinfo(ip, { timeoutMs })
        .then((record) => {
          const location = toIpGeoLocation(ip, record)
          cache?.set(ip, location)
          return location
        })
        .finally(() => {
          inFlight.delete(ip)
        })
      inFlight.set(ip, pending)
    }
    return pending
  }

  return {
    name: 'ipinfo',

    async lookup(input: string): Promise<IpGeoLocation | null> {
      requireIpinfoToken()
      const local = answerLocally(input)
      if (local.done) return local.value
      return resolveLocation(await fetchOne(local.ip))
    },

    async lookupBatch(inputs: readonly string[]): Promise<Record<string, IpGeoLocation | null>> {
      requireIpinfoToken()
      const distinct = [...new Set(inputs)]
      const results = new Map<string, IpGeoLocation | null>()
      /** Inputs still to fetch, grouped by canonical address (`'::ffff:8.8.8.8'` and `'8.8.8.8'` share one). */
      const inputsByIp = new Map<string, string[]>()

      for (const input of distinct) {
        const local = answerLocally(input)
        if (local.done) {
          results.set(input, local.value)
        } else {
          const group = inputsByIp.get(local.ip)
          if (group) group.push(input)
          else inputsByIp.set(local.ip, [input])
        }
      }

      const pending = [...inputsByIp.keys()]
      for (let start = 0; start < pending.length; start += IPINFO_BATCH_LIMIT) {
        const chunk = pending.slice(start, start + IPINFO_BATCH_LIMIT)
        const records = await fetchIpinfoBatch(chunk, { timeoutMs: batchTimeoutMs })
        for (const ip of chunk) {
          const record = records[ip]
          let location: IpGeoLocation | undefined
          if (record) {
            location = toIpGeoLocation(ip, record)
            cache?.set(ip, location)
          }
          for (const input of inputsByIp.get(ip) ?? []) {
            results.set(input, location === undefined ? null : resolveLocation(location))
          }
        }
      }

      return Object.fromEntries(distinct.map((input) => [input, results.get(input) ?? null]))
    },

    clearCache(): void {
      cache?.clear()
    },
  }
}

/**
 * The IPinfo provider with default settings: bogons resolve
 * `{ ip, isBogon: true }`, answers are cached (10,000 addresses, one hour),
 * single lookups time out after 10 s and batches after 30 s.
 */
export const provider: IpinfoProvider = createProvider()
