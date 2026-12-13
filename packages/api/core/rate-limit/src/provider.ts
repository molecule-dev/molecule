/**
 * Rate-limit provider bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-rate-limit-memory`) call `setProvider()` during setup.
 * Application code uses the convenience functions which delegate to the bonded provider.
 *
 * @module
 */

import { bond, expectBond, getLogger, isBonded, require as bondRequire } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'

import type {
  RateLimitBucket,
  RateLimitConsumeOptions,
  RateLimitOptions,
  RateLimitProvider,
  RateLimitReservation,
  RateLimitResult,
  ReserveBucketsOptions,
} from './types.js'

const logger = getLogger()

const BOND_TYPE = 'rate-limit'
expectBond(BOND_TYPE)

/**
 * Registers a rate-limit provider as the active singleton. Called by bond
 * packages during application startup.
 *
 * @param provider - The rate-limit provider implementation to bond.
 */
export const setProvider = (provider: RateLimitProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded rate-limit provider, throwing if none is configured.
 *
 * @returns The bonded rate-limit provider.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const getProvider = (): RateLimitProvider => {
  try {
    return bondRequire<RateLimitProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      t('rateLimit.error.noProvider', undefined, {
        defaultValue:
          "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider).",
      }),
      { cause: error },
    )
  }
}

/**
 * Checks whether a rate-limit provider is currently bonded.
 *
 * @returns `true` if a rate-limit provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Checks whether a request identified by `key` is within the rate limit
 * without consuming a token.
 *
 * @param key - Unique identifier for the rate limit bucket (e.g. IP, user ID).
 * @returns The current rate limit state for the key.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const check = async (key: string): Promise<RateLimitResult> => {
  return getProvider().check(key)
}

/**
 * Consumes one or more tokens from the rate limit bucket.
 *
 * @param key - Unique identifier for the rate limit bucket.
 * @param cost - Number of tokens to consume (defaults to 1).
 * @param options - Optional per-call `windowMs`/`max` overrides (never mutates global config).
 * @returns The updated rate limit state after consumption.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const consume = async (
  key: string,
  cost?: number,
  options?: RateLimitConsumeOptions,
): Promise<RateLimitResult> => {
  return options !== undefined
    ? getProvider().consume(key, cost, options)
    : getProvider().consume(key, cost)
}

/**
 * Resets the rate limit state for a given key.
 *
 * @param key - Unique identifier for the rate limit bucket to reset.
 * @returns A promise that resolves when the bucket has been reset.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const reset = async (key: string): Promise<void> => {
  return getProvider().reset(key)
}

/**
 * Returns the number of remaining tokens for a given key.
 *
 * @param key - Unique identifier for the rate limit bucket.
 * @returns Number of remaining requests in the current window.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const getRemaining = async (key: string): Promise<number> => {
  return getProvider().getRemaining(key)
}

/**
 * Refunds (un-consumes) previously consumed tokens for a key on the bonded provider,
 * rolling back a prior {@link consume}.
 *
 * @param key - Unique identifier for the rate limit bucket.
 * @param cost - Number of tokens to refund (defaults to 1).
 * @returns A promise that resolves when the tokens have been refunded.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const refund = async (key: string, cost?: number): Promise<void> => {
  return getProvider().refund(key, cost)
}

/**
 * Applies new rate limit configuration to the bonded provider.
 *
 * @param options - The rate limit options to apply.
 * @throws {Error} If no rate-limit provider has been bonded.
 */
export const configure = (options: RateLimitOptions): void => {
  getProvider().configure(options)
}

/**
 * Atomically reserves tokens across one or more rate-limit buckets (for example
 * both client IP and attempted account identifier on login, signup, or OTP
 * verification routes).
 *
 * Every bucket is consumed up front to prevent concurrent check-then-consume
 * races. If any bucket denies the request (or throws), tokens already taken
 * from earlier buckets in this call are immediately refunded so a rejected
 * request never drains sibling buckets. On success, callers can invoke the
 * idempotent `release()` function to refund the reserved tokens (for example
 * when authentication succeeds).
 *
 * @param buckets - Ordered list of buckets to reserve.
 * @param options - Optional reservation behavior (such as `failOpen`).
 * @returns Whether every bucket admitted the request, the max `retryAfter` in
 *   seconds, the collected provider results, and an idempotent `release()`.
 */
export const reserveBuckets = async (
  buckets: readonly RateLimitBucket[],
  options?: ReserveBucketsOptions,
): Promise<RateLimitReservation> => {
  const failOpen = options?.failOpen ?? false
  const noopRelease = async (): Promise<void> => undefined

  if (buckets.length === 0) {
    return { allowed: true, retryAfter: 0, results: [], release: noopRelease }
  }

  if (!hasProvider()) {
    if (failOpen) {
      return { allowed: true, retryAfter: 0, results: [], release: noopRelease }
    }
    // Delegate to getProvider() so the standard localized error is thrown.
    getProvider()
  }

  const provider = getProvider()
  const taken: Array<{ key: string; cost: number }> = []
  const results: RateLimitResult[] = []
  let retryAfter = 0
  let denied = false

  const releaseTaken = async (): Promise<void> => {
    const toRefund = taken.splice(0)
    if (toRefund.length === 0) return
    await Promise.all(
      toRefund.map((entry) =>
        provider.refund(entry.key, entry.cost).catch((error: unknown) => {
          logger.warn('[api-rate-limit] failed to refund reserved bucket token', {
            key: entry.key,
            error,
          })
        }),
      ),
    )
  }

  try {
    for (const bucket of buckets) {
      const cost = bucket.cost ?? 1
      const consumeOptions: RateLimitConsumeOptions | undefined =
        bucket.windowMs !== undefined || bucket.max !== undefined
          ? {
              ...(bucket.windowMs !== undefined ? { windowMs: bucket.windowMs } : {}),
              ...(bucket.max !== undefined ? { max: bucket.max } : {}),
            }
          : undefined
      const result =
        consumeOptions !== undefined
          ? await provider.consume(bucket.key, cost, consumeOptions)
          : await provider.consume(bucket.key, cost)
      results.push(result)
      if (result.allowed) {
        taken.push({ key: bucket.key, cost })
      } else {
        denied = true
        retryAfter = Math.max(retryAfter, result.retryAfter ?? 1)
      }
    }
  } catch (error) {
    await releaseTaken()
    if (failOpen) {
      logger.warn('[api-rate-limit] provider error during reserveBuckets (failing open)', { error })
      return { allowed: true, retryAfter: 0, results, release: noopRelease }
    }
    throw error
  }

  if (denied) {
    await releaseTaken()
    return { allowed: false, retryAfter, results, release: noopRelease }
  }

  return { allowed: true, retryAfter: 0, results, release: releaseTaken }
}
