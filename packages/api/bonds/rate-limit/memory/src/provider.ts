/**
 * In-memory implementation of the rate-limit provider.
 *
 * Uses a simple fixed-window algorithm with a `Map` for storage.
 * Suitable for development and single-instance deployments.
 * Not suitable for multi-instance/clustered environments — use
 * `@molecule/api-rate-limit-redis` for distributed rate limiting.
 *
 * @module
 */

import type {
  RateLimitConsumeOptions,
  RateLimitOptions,
  RateLimitProvider,
  RateLimitResult,
} from '@molecule/api-rate-limit'

import type { MemoryBucket } from './types.js'

/** Default window: 60 seconds. */
const DEFAULT_WINDOW_MS = 60_000

/** Default max requests per window. */
const DEFAULT_MAX = 100

/** Upper bound on simultaneously tracked identities, including within a single window. */
const MAX_BUCKETS = 10_000

/** Store of active rate limit buckets keyed by prefixed key. */
const store = new Map<string, MemoryBucket>()

/** Current configuration. */
let config: RateLimitOptions = {
  windowMs: DEFAULT_WINDOW_MS,
  max: DEFAULT_MAX,
}

/** Cleanup interval handle. */
let cleanupTimer: ReturnType<typeof setInterval> | null = null

/**
 * Starts the periodic cleanup of expired buckets.
 * Runs every `windowMs` to prevent unbounded memory growth.
 */
const startCleanup = (): void => {
  stopCleanup()
  cleanupTimer = setInterval(
    () => {
      const now = Date.now()
      for (const [key, bucket] of store) {
        if (now - bucket.windowStart >= config.windowMs) {
          store.delete(key)
        }
      }
    },
    Math.min(config.windowMs, 2_147_483_647),
  )

  // Allow the process to exit even if the timer is still running
  if (cleanupTimer && typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
    cleanupTimer.unref()
  }
}

/**
 * Stops the periodic cleanup timer.
 */
const stopCleanup = (): void => {
  if (cleanupTimer !== null) {
    clearInterval(cleanupTimer)
    cleanupTimer = null
  }
}

/**
 * Resolves the full key including any configured prefix.
 *
 * @param key - The raw bucket key.
 * @returns The prefixed key.
 */
const resolveKey = (key: string): string => {
  return config.keyPrefix ? `${config.keyPrefix}:${key}` : key
}

/**
 * Returns an existing bucket or an unstored estimate for a new key. At capacity,
 * the oldest live window supplies the retry time without evicting an active limit.
 *
 * @param fullKey - The prefixed bucket key.
 * @returns The current bucket.
 */
const getBucket = (
  fullKey: string,
  windowMs: number = config.windowMs,
  max: number = config.max,
): MemoryBucket => {
  const now = Date.now()
  const existing = store.get(fullKey)

  if (existing && now - existing.windowStart < windowMs) {
    return existing
  }

  if (existing) store.delete(fullKey)
  if (store.size >= MAX_BUCKETS) {
    // New buckets are inserted in window-start order. Reclaim expired space
    // even if the periodic cleanup callback has not had a chance to run.
    for (const [key, oldest] of store) {
      if (now - oldest.windowStart < windowMs) {
        return { consumed: max, windowStart: oldest.windowStart }
      }
      store.delete(key)
      break
    }
  }
  return { consumed: 0, windowStart: now }
}

/**
 * Builds a `RateLimitResult` from the current bucket state.
 *
 * @param bucket - The bucket to build the result from.
 * @param allowed - Whether the request is allowed.
 * @param windowMs - Effective window in milliseconds.
 * @param max - Effective maximum requests per window.
 * @returns The rate limit result.
 */
const buildResult = (
  bucket: MemoryBucket,
  allowed: boolean,
  windowMs: number = config.windowMs,
  max: number = config.max,
): RateLimitResult => {
  const remaining = Math.max(0, max - bucket.consumed)
  const resetAt = new Date(bucket.windowStart + windowMs)
  const result: RateLimitResult = {
    allowed,
    remaining,
    total: max,
    resetAt,
  }

  if (!allowed) {
    result.retryAfter = Math.max(1, Math.ceil((resetAt.getTime() - Date.now()) / 1000))
  }

  return result
}

/**
 * In-memory rate-limit provider.
 *
 * Implements the `RateLimitProvider` interface using a fixed-window algorithm
 * backed by an in-memory `Map`.
 */
export const provider: RateLimitProvider = {
  async check(key: string): Promise<RateLimitResult> {
    const fullKey = resolveKey(key)
    const bucket = getBucket(fullKey)
    const allowed = bucket.consumed < config.max
    return buildResult(bucket, allowed)
  },

  async consume(
    key: string,
    cost = 1,
    options?: RateLimitConsumeOptions,
  ): Promise<RateLimitResult> {
    if (!Number.isSafeInteger(cost) || cost <= 0) {
      throw new RangeError('Rate limit cost must be a positive safe integer')
    }
    const windowMs = options?.windowMs ?? config.windowMs
    const max = options?.max ?? config.max
    if (!Number.isSafeInteger(windowMs) || windowMs <= 0 || !Number.isSafeInteger(max) || max < 0) {
      throw new RangeError(
        'Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer',
      )
    }
    const fullKey = resolveKey(key)
    const bucket = getBucket(fullKey, windowMs, max)

    const wouldExceed = bucket.consumed + cost > max
    if (wouldExceed) {
      return buildResult(bucket, false, windowMs, max)
    }

    bucket.consumed += cost
    store.set(fullKey, bucket)
    return buildResult(bucket, true, windowMs, max)
  },

  async reset(key: string): Promise<void> {
    const fullKey = resolveKey(key)
    store.delete(fullKey)
  },

  async getRemaining(key: string): Promise<number> {
    const fullKey = resolveKey(key)
    const bucket = getBucket(fullKey)
    return Math.max(0, config.max - bucket.consumed)
  },

  async refund(key: string, cost = 1): Promise<void> {
    if (cost <= 0) {
      return
    }
    if (!Number.isSafeInteger(cost)) throw new RangeError('Refund cost must be a safe integer')
    const fullKey = resolveKey(key)
    // Read the existing bucket directly — never create/refresh one via getBucket,
    // since there's nothing to refund on an unknown or expired window.
    const bucket = store.get(fullKey)
    if (!bucket || Date.now() - bucket.windowStart >= config.windowMs) {
      return
    }
    bucket.consumed = Math.max(0, bucket.consumed - cost)
    if (bucket.consumed === 0) store.delete(fullKey)
  },

  configure(options: RateLimitOptions): void {
    const next = { ...config, ...options }
    if (
      !Number.isSafeInteger(next.windowMs) ||
      next.windowMs <= 0 ||
      !Number.isSafeInteger(next.max) ||
      next.max < 0
    ) {
      throw new RangeError(
        'Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer',
      )
    }
    const windowChanged = next.windowMs !== config.windowMs
    config = next
    if (windowChanged) startCleanup()
  },
}

// Start cleanup on module load
startCleanup()
