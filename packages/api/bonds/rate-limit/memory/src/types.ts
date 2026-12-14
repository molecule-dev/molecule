/**
 * Types for the in-memory rate limit provider.
 *
 * @module
 */

import type { RateLimitOptions } from '@molecule/api-rate-limit'

/**
 * A single rate limit bucket entry tracking token consumption within a window.
 */
export interface MemoryBucket {
  /** Number of tokens consumed in the current window. */
  consumed: number

  /** Timestamp (ms since epoch) when the current window started. */
  windowStart: number

  /** Window duration (ms) this bucket was created with. */
  windowMs: number

  /** Maximum requests allowed within this bucket's window. */
  max: number

  /** Logical isolation scope this bucket belongs to, or `null` for unscoped keys. */
  scope?: string | null
}

/**
 * Configuration options for {@link createProvider}.
 */
export interface MemoryRateLimitOptions extends Partial<RateLimitOptions> {
  /**
   * Maximum simultaneously tracked keys within a single colon-namespaced scope
   * (e.g. `login:acct`, `login:ip`, `webhook:mailgun`). Each scope owns its own
   * isolated map so flooding one or more unauthenticated scopes cannot starve
   * unrelated routes.
   *
   * @defaultValue `2000`
   */
  maxBucketsPerScope?: number

  /**
   * Maximum simultaneously tracked unscoped keys (keys without a colon prefix).
   *
   * @defaultValue `10000`
   */
  maxUnscopedBuckets?: number

  /**
   * Maximum distinct logical scopes tracked before additional unknown scopes
   * share an isolated overflow map.
   *
   * @defaultValue `256`
   */
  maxScopes?: number

  /**
   * When `true` (default), IPv6 addresses in IP-keyed buckets are normalized to
   * their `/64` subnet prefix and IPv4-mapped IPv6 addresses (`::ffff:x.y.z.w`)
   * collapse to IPv4 so rotating IPv6 interface identifiers cannot bypass IP
   * ceilings.
   *
   * @defaultValue `true`
   */
  normalizeIpv6Prefix?: boolean
}
