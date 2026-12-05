/**
 * Redis sliding-window implementation of the rate-limit provider.
 *
 * Uses a sorted set per key to implement a precise sliding-window algorithm.
 * Each request is recorded as a member with a timestamp score, and expired
 * entries are pruned on every operation. This is more accurate than a
 * fixed-window approach and suitable for distributed/multi-instance deployments.
 *
 * `consume()` is **atomic**: the prune → count → limit-check → conditional
 * insert all run inside a single server-side Lua script (`EVAL`), so concurrent
 * requests against the same key cannot overshoot the limit (no check-then-act
 * race). `check()`/`getRemaining()` are read-only estimates and intentionally
 * non-mutating.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import { Redis } from 'ioredis'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type {
  RateLimitConsumeOptions,
  RateLimitOptions,
  RateLimitProvider,
  RateLimitResult,
} from '@molecule/api-rate-limit'

import type { RedisFailMode, RedisRateLimitOptions } from './types.js'

/** Bonded logger (falls back to console) for surfacing backend degradation. */
const logger = getLogger()

/**
 * Atomic sliding-window consume script.
 *
 * Runs entirely server-side in one round trip so the count-and-increment is a
 * single atomic operation (no check-then-act race across separate awaits):
 *
 * 1. `ZREMRANGEBYSCORE` — prune entries older than the window.
 * 2. `ZCARD` — count entries currently in the window.
 * 3. Compare `count + cost` against `max`; if it would exceed, reject without
 *    mutating (return `{0, count}`).
 * 4. Otherwise `ZADD` one member per unit of cost and `PEXPIRE` the key to the
 *    window length, returning `{1, count + cost}`.
 *
 * KEYS[1]  = the sorted-set key.
 * ARGV[1]  = window-start score (entries with score <= this are pruned).
 * ARGV[2]  = `now` score applied to inserted members.
 * ARGV[3]  = max requests allowed in the window.
 * ARGV[4]  = cost (number of members to insert).
 * ARGV[5]  = window length in ms (PEXPIRE TTL).
 * ARGV[6]  = a unique request ID. Members are generated only after admission.
 *
 * Returns `{ allowed (1|0), resultingCount }`.
 */
const CONSUME_SCRIPT = `
local windowStart = tonumber(ARGV[1])
local now = ARGV[2]
local max = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local windowMs = tonumber(ARGV[5])

redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, windowStart)
local count = redis.call('ZCARD', KEYS[1])

if count + cost > max then
  return { 0, count }
end

for i = 1, cost do
  redis.call('ZADD', KEYS[1], now, ARGV[6] .. ':' .. i)
end
redis.call('PEXPIRE', KEYS[1], windowMs)

return { 1, count + cost }
`

/** Default window: 60 seconds. */
const DEFAULT_WINDOW_MS = 60_000

/** Default max requests per window. */
const DEFAULT_MAX = 100

/** EVAL blocks other Redis clients while inserting one sorted-set member per token. */
const MAX_ATOMIC_COST = 1_000

/** Default key prefix for rate-limit sorted sets. */
const DEFAULT_KEY_PREFIX = 'rl:'

/**
 * Resolves the failure policy. Only an explicit 'open' admits requests during an outage.
 *
 * @param option - Explicit `failMode` from provider options, if any.
 * @returns The effective fail mode.
 */
const resolveFailMode = (option?: RedisFailMode): RedisFailMode => {
  return (option ?? process.env.REDIS_RATE_LIMIT_FAIL_MODE) === 'open' ? 'open' : 'closed'
}

/** Report the failure class without logging Redis commands, bucket keys or connection URLs. */
function reportFailure(operation: string, cause: unknown): Error {
  const error = new Error(`Redis ${operation} failed`)
  if (cause instanceof Error) error.name = cause.name
  trackBondFailure({ bond: 'rate-limit-redis', operation, error })
  return error
}

/**
 * Creates a Redis-backed rate-limit provider implementing the sliding-window
 * algorithm. Reads `REDIS_URL`, `REDIS_HOST`, `REDIS_PORT`, and `REDIS_PASSWORD`
 * from environment variables when explicit options are not provided.
 *
 * @param redisOptions - Redis connection and behavior options.
 * @returns A `RateLimitProvider` backed by Redis.
 */
export const createProvider = (redisOptions?: RedisRateLimitOptions): RateLimitProvider => {
  const url = redisOptions?.url ?? process.env.REDIS_URL
  const host = redisOptions?.host ?? process.env.REDIS_HOST ?? 'localhost'
  const port = redisOptions?.port ?? parseInt(process.env.REDIS_PORT ?? '6379', 10)
  const password = redisOptions?.password ?? process.env.REDIS_PASSWORD
  const redisKeyPrefix = redisOptions?.keyPrefix ?? DEFAULT_KEY_PREFIX
  const failMode = resolveFailMode(redisOptions?.failMode)

  let client: Redis
  try {
    client = url
      ? new Redis(url, { keyPrefix: redisKeyPrefix })
      : new Redis({
          host,
          port,
          password,
          db: redisOptions?.db ?? 0,
          keyPrefix: redisKeyPrefix,
        })
    client.on('error', (error) => {
      reportFailure('connect', error)
    })
  } catch (error) {
    reportFailure('connect', error)
    throw error
  }

  /** Current rate-limit configuration. */
  let config: RateLimitOptions = {
    windowMs: DEFAULT_WINDOW_MS,
    max: DEFAULT_MAX,
  }

  /**
   * Resolves the full Redis key for a rate-limit bucket.
   *
   * @param key - The raw bucket key.
   * @returns The key with optional user-level prefix applied.
   */
  const resolveKey = (key: string): string => {
    return config.keyPrefix ? `${config.keyPrefix}:${key}` : key
  }

  /**
   * Counts current requests in the sliding window and prunes expired entries.
   * Batches the prune + count into a single Redis pipeline (one round trip).
   * NOTE: a pipeline only batches commands — it is **not** atomic, so this is a
   * point-in-time estimate suitable for the read-only `check()`/`getRemaining()`
   * paths. The mutating `consume()` path must not rely on a separate read here;
   * it uses the atomic {@link CONSUME_SCRIPT} (`EVAL`) instead.
   *
   * @param fullKey - The resolved Redis key.
   * @param now - Current timestamp in milliseconds.
   * @returns The number of requests currently in the window.
   */
  const countInWindow = async (fullKey: string, now: number): Promise<number> => {
    const windowStart = now - config.windowMs
    const pipeline = client.pipeline()
    pipeline.zremrangebyscore(fullKey, 0, windowStart)
    pipeline.zcard(fullKey)
    const results = await pipeline.exec()

    // A null/short pipeline reply or a per-command error means Redis is
    // unreachable/failing — do NOT silently treat it as an empty window (that
    // is the fail-open-without-a-signal bug). Throw so the caller logs it and
    // applies the configured failMode.
    if (!results || !results[0] || !results[1]) {
      throw new Error('Redis pipeline returned no results (connection error)')
    }
    const [pruneError] = results[0]
    const [countError, count] = results[1]
    if (pruneError || countError) throw pruneError ?? countError
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new Error('Invalid Redis window count')
    }
    return count
  }

  /**
   * Builds the result to return when a Redis backend error prevents a real
   * limit decision, honoring {@link failMode}: `'open'` admits (empty window),
   * `'closed'` denies (full window → 429).
   *
   * @param now - Current timestamp in milliseconds.
   * @returns A `RateLimitResult` reflecting the configured fail mode.
   */
  const failResult = (now: number, limits: RateLimitOptions, cost = 1): RateLimitResult => {
    const count = failMode === 'closed' ? limits.max : 0
    return buildResult(count, cost <= limits.max - count, now, limits)
  }

  /**
   * Logs a Redis backend error at `error` severity so the degradation is never
   * silent, naming the operation and the chosen fail behavior.
   *
   * @param operation - The provider operation that failed (`check`/`consume`/`getRemaining`).
   * @param error - The underlying Redis error.
   */
  const logBackendError = (operation: string, error: unknown): void => {
    logger.error(
      `[api-rate-limit-redis] Redis error during ${operation}. Applying the ${failMode} failure policy.`,
      { error: reportFailure(operation, error) },
    )
  }

  /**
   * Builds a `RateLimitResult` from the current window state.
   *
   * @param count - Number of consumed tokens in the current window.
   * @param allowed - Whether the request is allowed.
   * @param now - Current timestamp in milliseconds.
   * @returns The rate limit result.
   */
  const buildResult = (
    count: number,
    allowed: boolean,
    now: number,
    limits: RateLimitOptions,
  ): RateLimitResult => {
    const remaining = Math.max(0, limits.max - count)
    const resetAt = new Date(now + limits.windowMs)
    const result: RateLimitResult = {
      allowed,
      remaining,
      total: limits.max,
      resetAt,
    }

    if (!allowed) {
      result.retryAfter = Math.max(1, Math.ceil(limits.windowMs / 1000))
    }

    return result
  }

  return {
    async check(key: string): Promise<RateLimitResult> {
      const limits = config
      const fullKey = resolveKey(key)
      const now = Date.now()
      try {
        const count = await countInWindow(fullKey, now)
        const allowed = count < limits.max
        return buildResult(count, allowed, now, limits)
      } catch (error) {
        logBackendError('check', error)
        return failResult(now, limits)
      }
    },

    async consume(
      key: string,
      cost = 1,
      options?: RateLimitConsumeOptions,
    ): Promise<RateLimitResult> {
      const windowMs = options?.windowMs ?? config.windowMs
      const max = options?.max ?? config.max
      if (
        !Number.isSafeInteger(windowMs) ||
        windowMs <= 0 ||
        !Number.isSafeInteger(max) ||
        max < 0
      ) {
        throw new RangeError(
          'Rate limit windowMs must be a positive safe integer and max a nonnegative safe integer',
        )
      }
      const limits: RateLimitOptions = options !== undefined ? { ...config, windowMs, max } : config
      if (!Number.isSafeInteger(cost) || cost <= 0) {
        throw new RangeError('Rate limit cost must be a positive safe integer')
      }
      if (cost > MAX_ATOMIC_COST && cost <= limits.max) {
        throw new RangeError(
          `A Redis rate limit operation can consume at most ${MAX_ATOMIC_COST} tokens`,
        )
      }
      const fullKey = resolveKey(key)
      const now = Date.now()
      const windowStart = now - limits.windowMs

      // Atomically prune → count → check → conditionally insert in a single
      // server-side Lua script. This eliminates the check-then-act race that a
      // separate read (countInWindow) + write (pipeline) suffered under
      // concurrency, which let N concurrent requests all read count=0 and pass.
      try {
        const reply = await client.eval(
          CONSUME_SCRIPT,
          1,
          fullKey,
          String(windowStart),
          String(now),
          String(max),
          String(cost),
          String(limits.windowMs),
          randomUUID(),
        )

        // Reply shape: [allowed (1|0), resultingCount]. A non-array reply means
        // the script/connection misbehaved — treat it as a backend error rather
        // than silently admitting (the old fail-open-without-a-signal bug).
        if (
          !Array.isArray(reply) ||
          reply.length !== 2 ||
          (reply[0] !== 0 && reply[0] !== 1) ||
          !Number.isSafeInteger(reply[1]) ||
          reply[1] < 0 ||
          (reply[0] === 1 && (reply[1] < cost || reply[1] > max))
        ) {
          throw new Error('Invalid Redis consume result')
        }
        return buildResult(reply[1], reply[0] === 1, now, limits)
      } catch (error) {
        // Redis is unreachable or the script failed. Log loudly, then apply the
        // configured failMode.
        logBackendError('consume', error)
        return failResult(now, limits, cost)
      }
    },

    async reset(key: string): Promise<void> {
      const fullKey = resolveKey(key)
      try {
        await client.del(fullKey)
      } catch (error) {
        reportFailure('reset', error)
        throw error
      }
    },

    async getRemaining(key: string): Promise<number> {
      const { max } = config
      const fullKey = resolveKey(key)
      const now = Date.now()
      try {
        const count = await countInWindow(fullKey, now)
        return Math.max(0, max - count)
      } catch (error) {
        logBackendError('getRemaining', error)
        // Fail-open reports a full budget; fail-closed reports none.
        return failMode === 'closed' ? 0 : max
      }
    },

    async refund(key: string, cost = 1): Promise<void> {
      // Guard a non-positive cost: `ZREMRANGEBYRANK key 0 -1` would wipe the
      // WHOLE window (start rank 0 → stop -1), so never issue the command for it.
      if (cost <= 0) {
        return
      }
      if (!Number.isSafeInteger(cost)) throw new RangeError('Refund cost must be a safe integer')
      const fullKey = resolveKey(key)
      try {
        // Remove the `cost` most-recent members (highest ranks) from the sliding
        // window. Which specific members are pruned is irrelevant for counting —
        // the decrement magnitude is exact — and the command is a no-op on a
        // missing/empty key, so an over-refund can't push the count below zero.
        await client.zremrangebyrank(fullKey, -cost, -1)
      } catch (error) {
        // A refund failure only leaves the token counted (a minor over-count that
        // self-heals as the window slides); never fail the request over it, but
        // don't swallow the degradation silently either.
        logger.warn(
          '[api-rate-limit-redis] Redis error during refund; token stays counted. ' +
            'Rate limiting is briefly over-counting until Redis recovers.',
          { error: reportFailure('refund', error) },
        )
      }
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
}

/** Lazily-initialized default provider instance. */
let _provider: RateLimitProvider | null = null

/**
 * Default Redis rate-limit provider instance. Lazily initialises on first
 * property access using environment variables for connection config.
 */
export const provider: RateLimitProvider = new Proxy({} as RateLimitProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
