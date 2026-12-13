/**
 * Type definitions for rate-limit core interface.
 *
 * @module
 */

/**
 * Configuration options for rate limiting.
 */
export interface RateLimitOptions {
  /** Time window in milliseconds. */
  windowMs: number

  /** Maximum number of requests allowed within the window. */
  max: number

  /** Optional prefix for rate limit keys (useful for namespacing). */
  keyPrefix?: string

  /**
   * If `true`, a request that ends in failure (final HTTP status `>= 400`) is not
   * counted against the limit — its consumed token is refunded once the response
   * completes. Honored ONLY by {@link createRateLimitMiddleware}, which observes
   * the response status; a direct `consume()` call cannot know the outcome, so it
   * never rolls anything back.
   */
  skipFailedRequests?: boolean

  /**
   * If `true`, a request that ends in success (final HTTP status `< 400`) is not
   * counted against the limit — its consumed token is refunded once the response
   * completes. Honored ONLY by {@link createRateLimitMiddleware}; a direct
   * `consume()` call cannot know the outcome.
   */
  skipSuccessfulRequests?: boolean
}

/**
 * Result of a rate limit check or consumption.
 */
export interface RateLimitResult {
  /** Whether the request is allowed. */
  allowed: boolean

  /** Number of requests remaining in the current window. */
  remaining: number

  /** Total requests allowed in the window. */
  total: number

  /** Date when the current window resets. */
  resetAt: Date

  /** Seconds until the client should retry (present only when `allowed` is `false`). */
  retryAfter?: number
}

/**
 * Per-call limit overrides for {@link RateLimitProvider.consume}, applied only
 * to the single bucket consumption without mutating the provider's global config.
 */
export type RateLimitConsumeOptions = Partial<Pick<RateLimitOptions, 'windowMs' | 'max'>>

/**
 * Specification for one bucket inside an atomic multi-bucket reservation
 * ({@link reserveBuckets} or `createRateLimitMiddleware({ buckets })`).
 */
export interface RateLimitBucket {
  /** Unique identifier for the rate-limit bucket (e.g. `'login:ip:1.2.3.4'`). */
  key: string

  /** Optional per-bucket time window in milliseconds. */
  windowMs?: number

  /** Optional per-bucket maximum requests allowed within the window. */
  max?: number

  /** Number of tokens to consume from this bucket (defaults to 1). */
  cost?: number
}

/**
 * Options for {@link reserveBuckets}.
 */
export interface ReserveBucketsOptions {
  /**
   * When `true`, returns `{ allowed: true }` with a no-op `release` instead of
   * throwing if no rate-limit provider is bonded or the provider rejects with
   * an operational error. Defaults to `false` (fail closed / rethrow).
   */
  failOpen?: boolean
}

/**
 * Outcome of an atomic multi-bucket reservation via {@link reserveBuckets}.
 */
export interface RateLimitReservation {
  /** `true` only when every requested bucket allowed the reservation. */
  allowed: boolean

  /** Longest retry delay in seconds across rejected buckets (`0` when allowed). */
  retryAfter: number

  /** Individual provider results collected in bucket order. */
  results: RateLimitResult[]

  /**
   * Idempotently refunds every token reserved by this call (for example when a
   * login succeeds or a request is not a failed authentication guess). Safe to
   * call multiple times; no-op when `allowed` is `false`.
   */
  release: () => Promise<void>
}

/**
 * Rate limit provider interface.
 *
 * All rate limit providers must implement this interface.
 */
export interface RateLimitProvider {
  /**
   * Checks whether a request identified by `key` is within the rate limit
   * without consuming a token.
   *
   * @param key - Unique identifier for the rate limit bucket (e.g. IP, user ID).
   * @returns The current rate limit state for the key.
   */
  check(key: string): Promise<RateLimitResult>

  /**
   * Consumes one or more tokens from the rate limit bucket.
   *
   * @param key - Unique identifier for the rate limit bucket.
   * @param cost - Number of tokens to consume (defaults to 1).
   * @param options - Optional per-call `windowMs`/`max` overrides (never mutates global config).
   * @returns The updated rate limit state after consumption.
   */
  consume(key: string, cost?: number, options?: RateLimitConsumeOptions): Promise<RateLimitResult>

  /**
   * Resets the rate limit state for a given key.
   *
   * @param key - Unique identifier for the rate limit bucket to reset.
   */
  reset(key: string): Promise<void>

  /**
   * Returns the number of remaining tokens for a given key.
   *
   * @param key - Unique identifier for the rate limit bucket.
   * @returns Number of remaining requests in the current window.
   */
  getRemaining(key: string): Promise<number>

  /**
   * Refunds (un-consumes) previously consumed tokens for a key, rolling back a
   * prior {@link consume}. Used by {@link createRateLimitMiddleware} to honor
   * {@link RateLimitOptions.skipFailedRequests} /
   * {@link RateLimitOptions.skipSuccessfulRequests}: once the response status is
   * known, a request that should not count has its token rolled back.
   *
   * Providers refund the most recent consumption(s); the bucket never drops below
   * zero, and refunding an unknown/expired bucket (or a non-positive `cost`) is a
   * no-op.
   *
   * @param key - Unique identifier for the rate limit bucket.
   * @param cost - Number of tokens to refund (defaults to 1).
   */
  refund(key: string, cost?: number): Promise<void>

  /**
   * Applies new rate limit configuration to the provider.
   *
   * @param options - The rate limit options to apply.
   */
  configure(options: RateLimitOptions): void
}
