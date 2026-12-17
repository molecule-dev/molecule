/**
 * IP geolocation bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-ip-geolocation-ipinfo`) export a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * looks addresses up with `lookupIp()` / `lookupIpBatch()`.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type { IpGeoLocation, IpGeolocationProvider } from './types.js'

/** The bond category IP geolocation providers are registered under. */
export const BOND_TYPE = 'ip-geolocation'
expectBond(BOND_TYPE)

/**
 * How many `lookup()` calls `lookupIpBatch()` keeps in flight at once for a
 * provider without `lookupBatch()`, so a large batch does not burst the
 * vendor's rate limit.
 */
export const FALLBACK_BATCH_CONCURRENCY = 8

/**
 * Registers an IP geolocation provider as the active singleton. Called once
 * during application startup with a bond package's `provider`.
 *
 * @param provider - The IP geolocation provider implementation to bond.
 */
export const setProvider = (provider: IpGeolocationProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded IP geolocation provider, or `undefined` when none is
 * bonded. Use `requireProvider()` (or `lookupIp()`) on paths that must look up.
 *
 * @returns The bonded provider, or `undefined`.
 */
export const getProvider = (): IpGeolocationProvider | undefined => {
  return bondGet<IpGeolocationProvider>(BOND_TYPE)
}

/**
 * Checks whether an IP geolocation provider is currently bonded.
 *
 * @returns `true` if a provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded IP geolocation provider, throwing if none is bonded.
 *
 * @returns The bonded provider.
 * @throws {Error} If no IP geolocation provider has been bonded.
 */
export const requireProvider = (): IpGeolocationProvider => {
  return bondRequire<IpGeolocationProvider>(BOND_TYPE)
}

/**
 * Looks up where an IP address is with the bonded provider.
 *
 * Resolves `null` when `ip` is not an IP address, `{ ip, isBogon: true }`
 * (or `null`, by bond configuration) for a private / loopback / reserved
 * address, and the location otherwise. Rejects when no provider is bonded or
 * the provider could not answer.
 *
 * @param ip - The IPv4 or IPv6 address to look up.
 * @returns The location, or `null`.
 * @throws {Error} If no IP geolocation provider has been bonded, or the provider failed.
 */
export const lookupIp = async (ip: string): Promise<IpGeoLocation | null> => {
  return requireProvider().lookup(ip)
}

/**
 * Looks up many IP addresses with the bonded provider — in batched vendor
 * requests when the provider supports them, otherwise with at most
 * `FALLBACK_BATCH_CONCURRENCY` single lookups in flight.
 *
 * The result has one key per DISTINCT input string, exactly as given, mapped
 * to what `lookupIp()` would resolve for it. Rejects as a whole when any
 * vendor request fails.
 *
 * @param ips - The IPv4 / IPv6 addresses to look up.
 * @returns Each input mapped to its location or `null`.
 * @throws {Error} If no IP geolocation provider has been bonded, or the provider failed.
 */
export const lookupIpBatch = async (
  ips: readonly string[],
): Promise<Record<string, IpGeoLocation | null>> => {
  const provider = requireProvider()
  if (provider.lookupBatch) return provider.lookupBatch(ips)

  const distinct = [...new Set(ips)]
  const results: (IpGeoLocation | null)[] = new Array<IpGeoLocation | null>(distinct.length)
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed && next < distinct.length) {
      const index = next
      next += 1
      try {
        results[index] = await provider.lookup(distinct[index])
      } catch (error) {
        failed = true // stop the other workers from spending more quota
        throw error
      }
    }
  }
  const workers = Math.min(FALLBACK_BATCH_CONCURRENCY, distinct.length)
  await Promise.all(Array.from({ length: workers }, worker))
  return Object.fromEntries(distinct.map((ip, index) => [ip, results[index]]))
}
