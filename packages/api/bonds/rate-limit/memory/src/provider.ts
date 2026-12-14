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

/**
 * Per-scope ceiling for colon-namespaced keys (e.g. `auth:auth:*`, `login:acct:*`)
 * so an unauthenticated flood against one scope cannot exhaust the global map
 * and DoS unrelated routes (webhooks, authenticated writes, other auth scopes).
 */
const MAX_BUCKETS_PER_SCOPE = 2_000

/** Store of active rate limit buckets keyed by prefixed key. */
const store = new Map<string, MemoryBucket>()

/** Active bucket counts per colon-separated scope prefix. */
const scopeCounts = new Map<string, number>()

/**
 * Extracts a coarse scope prefix for colon-namespaced raw keys (up to two segments,
 * e.g. `auth:auth` or `login:acct`), excluding any global `config.keyPrefix` so
 * configuring a single global prefix does not reduce the 10,000-bucket capacity
 * of unscoped keys. Unscoped raw keys (no `:`) return `null` and are bounded only
 * by `MAX_BUCKETS`.
 *
 * @param rawKey - The unprefixed bucket key passed by the caller.
 * @returns Scope prefix, or `null` for unscoped keys.
 */
const scopeOf = (rawKey: string): string | null => {
  const first = rawKey.indexOf(':')
  if (first === -1) return null
  const second = rawKey.indexOf(':', first + 1)
  const rawScope = second === -1 ? rawKey.slice(0, first) : rawKey.slice(0, second)
  return config.keyPrefix ? `${config.keyPrefix}:${rawScope}` : rawScope
}

/** Deletes a bucket from the store and decrements its per-scope counter. */
const deleteBucket = (fullKey: string): void => {
  const existing = store.get(fullKey)
  if (!existing) return
  store.delete(fullKey)
  const scope = existing.scope ?? null
  if (scope !== null) {
    const next = (scopeCounts.get(scope) ?? 1) - 1
    if (next <= 0) scopeCounts.delete(scope)
    else scopeCounts.set(scope, next)
  }
}

/** Inserts or updates a bucket in the store and maintains per-scope counts. */
const setBucket = (fullKey: string, bucket: MemoryBucket): void => {
  const existed = store.has(fullKey)
  store.set(fullKey, bucket)
  if (!existed) {
    const scope = bucket.scope ?? null
    if (scope !== null) scopeCounts.set(scope, (scopeCounts.get(scope) ?? 0) + 1)
  }
}

/** Current configuration. */
let config: RateLimitOptions = {
  windowMs: DEFAULT_WINDOW_MS,
  max: DEFAULT_MAX,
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
  rawKey: string,
  windowMs?: number,
  max?: number,
): MemoryBucket => {
  const now = Date.now()
  const existing = store.get(fullKey)

  if (existing && now - existing.windowStart < existing.windowMs) {
    return existing
  }

  if (existing) deleteBucket(fullKey)
  const effectiveWindowMs = windowMs ?? config.windowMs
  const effectiveMax = max ?? config.max
  const scope = scopeOf(rawKey)
  const scopeAtCap = scope !== null && (scopeCounts.get(scope) ?? 0) >= MAX_BUCKETS_PER_SCOPE
  if (store.size >= MAX_BUCKETS || scopeAtCap) {
    // Reclaim expired entries on demand so the bounded store needs no background timer.
    // Sweep every expired entry in one pass so high-churn keys do not keep the map pinned at cap.
    let earliestReset = Infinity
    let earliestStart = now
    let earliestWindow = effectiveWindowMs
    let reclaimedGlobal = 0
    let reclaimedScope = 0
    for (const [key, entry] of store) {
      if (now - entry.windowStart >= entry.windowMs) {
        const entryScope = entry.scope ?? null
        deleteBucket(key)
        reclaimedGlobal += 1
        if (scope !== null && entryScope === scope) reclaimedScope += 1
        continue
      }
      if (!scopeAtCap || (entry.scope ?? null) === scope) {
        const reset = entry.windowStart + entry.windowMs
        if (reset < earliestReset) {
          earliestReset = reset
          earliestStart = entry.windowStart
          earliestWindow = entry.windowMs
        }
      }
    }
    const stillAtScopeCap = scopeAtCap && reclaimedScope === 0
    const stillAtGlobalCap = store.size >= MAX_BUCKETS && reclaimedGlobal === 0
    if (stillAtScopeCap || stillAtGlobalCap) {
      return {
        consumed: effectiveMax,
        windowStart: earliestStart,
        windowMs: earliestWindow,
        max: effectiveMax,
        scope,
      }
    }
  }
  return {
    consumed: 0,
    windowStart: now,
    windowMs: effectiveWindowMs,
    max: effectiveMax,
    scope,
  }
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
    const bucket = getBucket(fullKey, key)
    const allowed = bucket.consumed < bucket.max
    return buildResult(bucket, allowed, bucket.windowMs, bucket.max)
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
    const bucket = getBucket(fullKey, key, windowMs, max)
    const effectiveWindowMs = options?.windowMs ?? bucket.windowMs
    const effectiveMax = options?.max ?? bucket.max

    const wouldExceed = bucket.consumed + cost > effectiveMax
    if (wouldExceed) {
      return buildResult(bucket, false, effectiveWindowMs, effectiveMax)
    }

    bucket.windowMs = effectiveWindowMs
    bucket.max = effectiveMax
    bucket.consumed += cost
    setBucket(fullKey, bucket)
    return buildResult(bucket, true, effectiveWindowMs, effectiveMax)
  },

  async reset(key: string): Promise<void> {
    const fullKey = resolveKey(key)
    deleteBucket(fullKey)
  },

  async getRemaining(key: string): Promise<number> {
    const fullKey = resolveKey(key)
    const bucket = getBucket(fullKey, key)
    return Math.max(0, bucket.max - bucket.consumed)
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
    if (!bucket || Date.now() - bucket.windowStart >= bucket.windowMs) {
      return
    }
    bucket.consumed = Math.max(0, bucket.consumed - cost)
    if (bucket.consumed === 0) deleteBucket(fullKey)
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
    config = next
  },
}
