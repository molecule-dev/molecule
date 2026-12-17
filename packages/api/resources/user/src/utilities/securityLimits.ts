/**
 * Per-key sliding-window security rate limits for user auth flows (forgot-password
 * per-account/per-recipient caps and per-user 2FA failed-guess throttling).
 *
 * Delegates to the bonded `'rate-limit'` provider (`@molecule/api-rate-limit`) when
 * present, falling back to a bounded in-memory sliding-window map when no rate-limit
 * provider is bonded. Uses `@molecule/api-bond` lookup directly so `@molecule/api-rate-limit`
 * stays a genuinely optional peer.
 *
 * @module
 */

import { get, getLogger } from '@molecule/api-bond'

import type { RateLimitWindowConfig } from '../hooks.js'

const logger = getLogger()

/** Outcome of a security rate-limit check or consumption. */
export interface SecurityLimitResult {
  /** Whether the operation is permitted within the configured window. */
  allowed: boolean
  /** Approximate remaining quota in the current window. */
  remaining: number
  /** Seconds until the bucket opens again (`0` when allowed). */
  retryAfterSeconds: number
}

interface RateLimitBondResult {
  allowed: boolean
  remaining: number
  retryAfter?: number
}

interface RateLimitBond {
  check(key: string): Promise<RateLimitBondResult>
  consume(
    key: string,
    cost?: number,
    options?: { windowMs?: number; max?: number },
  ): Promise<RateLimitBondResult>
  reset(key: string): Promise<void>
  refund?(key: string, cost?: number): Promise<void>
}

const MAX_IN_MEMORY_KEYS = 10_000
const inMemoryBuckets = new Map<string, { timestamps: number[]; windowMs: number }>()

/**
 * Returns the bonded `'rate-limit'` provider when present and structurally valid.
 *
 * @returns The bonded provider, or `null` if none is wired.
 */
function getRateLimitBond(): RateLimitBond | null {
  const provider = get<Partial<RateLimitBond>>('rate-limit')
  if (
    provider &&
    typeof provider.check === 'function' &&
    typeof provider.consume === 'function' &&
    typeof provider.reset === 'function'
  ) {
    return provider as RateLimitBond
  }
  return null
}

/**
 * Prunes expired timestamps for a key in the in-memory sliding-window map.
 *
 * @param key - Bucket key.
 * @param windowMs - Active window length in milliseconds.
 * @param now - Current epoch time in milliseconds.
 * @returns Non-expired event timestamps for `key`.
 */
function pruneInMemory(key: string, windowMs: number, now: number): number[] {
  const entry = inMemoryBuckets.get(key)
  if (!entry) return []
  const cutoff = now - windowMs
  const active = entry.timestamps.filter((ts) => ts > cutoff)
  if (active.length === 0) {
    inMemoryBuckets.delete(key)
  } else {
    entry.timestamps = active
    entry.windowMs = windowMs
  }
  return active
}

/**
 * Bounds the in-memory map size by sweeping expired buckets first, then evicting the oldest key.
 *
 * @param now - Current epoch time in milliseconds.
 */
function enforceInMemoryBound(now: number): void {
  if (inMemoryBuckets.size < MAX_IN_MEMORY_KEYS) return
  for (const [k, entry] of inMemoryBuckets) {
    const cutoff = now - entry.windowMs
    const active = entry.timestamps.filter((ts) => ts > cutoff)
    if (active.length === 0) {
      inMemoryBuckets.delete(k)
    } else {
      entry.timestamps = active
    }
  }
  while (inMemoryBuckets.size >= MAX_IN_MEMORY_KEYS) {
    const oldestKey = inMemoryBuckets.keys().next().value
    if (oldestKey === undefined) break
    inMemoryBuckets.delete(oldestKey)
  }
}

/**
 * Checks whether `key` is currently within its security rate limit without consuming a token.
 *
 * @param key - Unique bucket key.
 * @param limit - Maximum events per window in seconds.
 * @returns Current admission state.
 */
export async function checkSecurityLimit(
  key: string,
  limit: RateLimitWindowConfig,
): Promise<SecurityLimitResult> {
  const windowMs = Math.max(1, Math.floor(limit.windowSeconds * 1000))
  const max = Math.max(0, Math.floor(limit.max))
  const provider = getRateLimitBond()

  if (provider) {
    try {
      const res = await provider.check(key)
      return {
        allowed: res.allowed,
        remaining: Math.max(0, res.remaining),
        retryAfterSeconds: res.allowed ? 0 : Math.max(1, res.retryAfter ?? 1),
      }
    } catch (error) {
      logger.warn('Security rate-limit check failed on bonded provider; falling back to memory', {
        key,
        error,
      })
    }
  }

  const now = Date.now()
  const active = pruneInMemory(key, windowMs, now)
  if (active.length >= max) {
    const oldest = active[0] ?? now
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
    return { allowed: false, remaining: 0, retryAfterSeconds }
  }

  return {
    allowed: true,
    remaining: Math.max(0, max - active.length),
    retryAfterSeconds: 0,
  }
}

/**
 * Atomically checks and consumes 1 token from `key` against `limit`.
 *
 * @param key - Unique bucket key.
 * @param limit - Maximum events per window in seconds.
 * @returns Whether the request was admitted and remaining quota.
 */
export async function consumeSecurityLimit(
  key: string,
  limit: RateLimitWindowConfig,
): Promise<SecurityLimitResult> {
  const windowMs = Math.max(1, Math.floor(limit.windowSeconds * 1000))
  const max = Math.max(0, Math.floor(limit.max))
  const provider = getRateLimitBond()

  if (provider) {
    try {
      const res = await provider.consume(key, 1, { windowMs, max })
      return {
        allowed: res.allowed,
        remaining: Math.max(0, res.remaining),
        retryAfterSeconds: res.allowed ? 0 : Math.max(1, res.retryAfter ?? 1),
      }
    } catch (error) {
      logger.warn('Security rate-limit consume failed on bonded provider; falling back to memory', {
        key,
        error,
      })
    }
  }

  const now = Date.now()
  const active = pruneInMemory(key, windowMs, now)
  if (active.length >= max) {
    const oldest = active[0] ?? now
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
    return { allowed: false, remaining: 0, retryAfterSeconds }
  }

  if (!inMemoryBuckets.has(key)) {
    enforceInMemoryBound(now)
  }

  active.push(now)
  inMemoryBuckets.set(key, { timestamps: active, windowMs })

  return {
    allowed: true,
    remaining: Math.max(0, max - active.length),
    retryAfterSeconds: 0,
  }
}

/**
 * Refunds previously consumed token(s) on `key` (for example, when an infrastructure error
 * prevents completing verification or when a downstream account cap skips sending mail).
 *
 * @param key - Unique bucket key.
 * @param cost - Number of tokens to refund (defaults to `1`).
 */
export async function refundSecurityLimit(key: string, cost = 1): Promise<void> {
  if (cost <= 0) return
  const provider = getRateLimitBond()

  if (provider) {
    if (typeof provider.refund === 'function') {
      try {
        await provider.refund(key, cost)
        return
      } catch (error) {
        logger.warn('Security rate-limit refund failed on bonded provider', { key, error })
      }
    }
    return
  }

  const entry = inMemoryBuckets.get(key)
  if (!entry) return
  entry.timestamps.splice(Math.max(0, entry.timestamps.length - cost), cost)
  if (entry.timestamps.length === 0) {
    inMemoryBuckets.delete(key)
  }
}

/**
 * Resets/clears all recorded attempts for `key` (for example, after a valid 2FA verification).
 *
 * @param key - Unique bucket key.
 */
export async function resetSecurityLimit(key: string): Promise<void> {
  const provider = getRateLimitBond()

  if (provider) {
    try {
      await provider.reset(key)
      return
    } catch (error) {
      logger.warn('Security rate-limit reset failed on bonded provider', { key, error })
    }
  }

  inMemoryBuckets.delete(key)
}

/**
 * Clears all in-memory security rate-limit buckets so unit tests stay isolated.
 */
export function resetSecurityLimitsForTests(): void {
  inMemoryBuckets.clear()
}
