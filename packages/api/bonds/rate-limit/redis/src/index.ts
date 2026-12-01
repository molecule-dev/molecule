/**
 * Redis sliding-window rate-limit provider for molecule.dev.
 *
 * Provides a distributed rate limiter backed by Redis sorted sets,
 * implementing a precise sliding-window algorithm. Suitable for
 * multi-instance and clustered deployments.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-rate-limit'
 * import { provider } from '@molecule/api-rate-limit-redis'
 *
 * setProvider(provider)
 *
 * // Or create a custom instance with explicit Redis config
 * import { createProvider } from '@molecule/api-rate-limit-redis'
 *
 * const redisRateLimit = createProvider({ url: 'redis://my-redis:6379' })
 * setProvider(redisRateLimit)
 *
 * // Explicitly admit requests during a Redis outage:
 * const available = createProvider({ url: 'redis://my-redis:6379', failMode: 'open' })
 * ```
 *
 * @remarks
 * - **Requires a reachable Redis server** (`REDIS_URL`, or `REDIS_HOST`/`REDIS_PORT`/
 *   `REDIS_PASSWORD`; defaults to `localhost:6379`). Connection config is read on FIRST
 *   use (lazy), so env vars may be set any time before the first rate-limit call.
 * - **Backend-failure policy is configurable and NEVER silent.** When Redis is
 *   unreachable/errors on a limit decision (`check`/`consume`/`getRemaining`), the error
 *   is ALWAYS logged at `error` severity, then the configured `failMode` applies:
 *   `'closed'` (default) denies the request (429). To admit requests during an outage,
 *   set the `failMode` option or `REDIS_RATE_LIMIT_FAIL_MODE` environment variable to `'open'`.
 * - `consume()` is atomic (single server-side Lua script) — concurrent requests cannot
 *   overshoot the limit. `check()`/`getRemaining()` are non-mutating estimates.
 *   A single operation can spend up to 1,000 tokens. Larger affordable costs throw a
 *   RangeError before contacting Redis, keeping server-side work bounded even for large budgets.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
