/**
 * Types for the IPinfo IP geolocation bond.
 *
 * @module
 */

import type { IpGeoLocation, IpGeolocationProvider } from '@molecule/api-ip-geolocation'

/**
 * What a bogon address (private, loopback, reserved) resolves to. Either way
 * it is answered locally, without a request or quota.
 *
 * - `'flag'` — `{ ip, isBogon: true }`: the caller can tell "no location
 *   exists for this address" apart from "not an address".
 * - `'null'` — `null`, like an input that is not an address.
 */
export type IpinfoBogonResult = 'flag' | 'null'

/**
 * In-memory cache settings. The cache holds successful answers only, keyed by
 * canonical address, and is per provider instance (per process).
 */
export interface IpinfoCacheOptions {
  /** The most addresses kept; the least recently used is evicted first. Default `10_000`. */
  maxEntries?: number
  /** How long an answer is reused, in milliseconds. Default one hour. */
  ttlMs?: number
}

/**
 * Options for `createProvider()`.
 */
export interface IpinfoProviderOptions {
  /** What a bogon address resolves to. Default `'flag'`. */
  bogons?: IpinfoBogonResult
  /** In-memory answer cache; `false` turns it off. Default 10,000 entries for one hour. */
  cache?: false | IpinfoCacheOptions
  /** How long one single-address request may take, in milliseconds. Default `10_000`. */
  timeoutMs?: number
  /** How long one `POST /batch` request (up to 1,000 addresses) may take, in milliseconds. Default `30_000`. */
  batchTimeoutMs?: number
}

/**
 * The IPinfo provider: the core interface with `lookupBatch` always present,
 * plus cache control.
 */
export interface IpinfoProvider extends IpGeolocationProvider {
  /**
   * Looks up many addresses with IPinfo's batch endpoint, 1,000 per request.
   * @param ips - The addresses to look up.
   */
  lookupBatch(ips: readonly string[]): Promise<Record<string, IpGeoLocation | null>>
  /** Forgets every cached answer. */
  clearCache(): void
}

/**
 * Per-request options for the low-level IPinfo client.
 */
export interface IpinfoRequestOptions {
  /** How long the request may take, in milliseconds. */
  timeoutMs?: number
}
