/**
 * Per-process plan-key cache.
 *
 * Resolving a user's effective plan key on every request would saturate the
 * database connection pool under load. The plan cache holds a short-lived
 * mapping from `userId` → effective plan key (with anonymous and expired-plan
 * handling already applied), evicted by TTL and bounded by a max-entries cap.
 *
 * The cache is a module-level singleton — there is one cache per process,
 * which is what production deployments want. Tests should call
 * `clearPlanCache()` between cases to avoid cross-test contamination.
 *
 * @module
 */

import { findById } from '@molecule/api-database'

import type { PlanCacheEntry, UserPlanFields } from './types.js'

const DEFAULT_TTL_MS = 300_000 // 5 minutes
const DEFAULT_MAX_ENTRIES = 50_000

let ttlMs = DEFAULT_TTL_MS
let maxEntries = DEFAULT_MAX_ENTRIES

/**
 * Optional app-specific demotion applied to the freshly-resolved
 * `(planKey, planExpiresAt)` on a cache MISS, before the result is cached.
 * Defaults to identity (no demotion). See {@link EffectivePlanKeyResolver} and
 * {@link configurePlanCache}.
 */
let resolveEffective: EffectivePlanKeyResolver = (planKey) => planKey

/**
 * Optional context-based resolver receiving the full loaded user record
 * ({@link EffectivePlanKeyContext}). When set, takes precedence over
 * {@link resolveEffective}.
 */
let resolvePlanKeyHook: PlanKeyResolver | null = null

/**
 * Optional cross-instance publish hook invoked whenever
 * {@link invalidateCachedPlanKey} runs.
 */
let onInvalidateHook: ((userId: string) => void | Promise<void>) | null = null

/** Teardown handle for the active cross-instance subscription, if any. */
let unsubscribeHook: (() => void) | null = null

const cache = new Map<string, PlanCacheEntry>()

/**
 * Monotonic per-user invalidation epoch plus global clear epoch. Guards
 * against a cache load-vs-invalidate race where an in-flight DB read started
 * before `invalidateCachedPlanKey(userId)` / `clearPlanCache()` finishes
 * afterwards and would otherwise cache stale data for a full TTL.
 */
let globalEpoch = 0
const userEpochs = new Map<string, number>()

const getEpoch = (userId: string): number => globalEpoch + (userEpochs.get(userId) ?? 0)

const bumpUserEpoch = (userId: string): void => {
  userEpochs.set(userId, (userEpochs.get(userId) ?? 0) + 1)
}

/**
 * App-specific hook that maps a stored `(planKey, planExpiresAt)` pair to the
 * EFFECTIVE plan key — applied by {@link getCachedPlanKey} on every cache miss
 * before the value is cached, so the cached (hot-path) result already reflects
 * the app's plan-key semantics.
 *
 * May be synchronous or asynchronous. Always invoked with exactly three
 * positional arguments so callers with optional trailing test parameters (such
 * as `now = Date.now()`) remain safe. To inspect additional columns from the
 * loaded user row, configure {@link PlanCacheOptions.resolvePlanKey} instead.
 *
 * @param planKey - The user's stored plan key (or `null` when unset or expired).
 * @param planExpiresAt - The user's stored plan expiry, or `null`.
 * @param userId - The user whose plan is being resolved.
 * @returns The effective plan key (possibly demoted), or `null` for default tier.
 */
export type EffectivePlanKeyResolver = (
  planKey: string | null,
  planExpiresAt: string | null | undefined,
  userId: string,
) => string | null | Promise<string | null>

/** Context passed to {@link PlanKeyResolver} on plan-cache misses. */
export interface EffectivePlanKeyContext {
  /** The user's stored plan key (or `null` when unset or expired). */
  planKey: string | null
  /** The user's stored plan expiry, or `null`. */
  planExpiresAt: string | null
  /** The user whose plan is being resolved. */
  userId: string
  /** The full loaded user record from `findById('users', userId)`, or `null`. */
  user: (UserPlanFields & Record<string, unknown>) | null
}

/**
 * Context-based plan-key resolver receiving the loaded user row so tier rules
 * depending on additional user columns (for example phone verification, trial
 * flags, or organization overrides) avoid issuing a second user query.
 */
export type PlanKeyResolver = (
  context: EffectivePlanKeyContext,
) => string | null | Promise<string | null>

/** Configuration options for the plan cache. */
export interface PlanCacheOptions {
  /** Cache entry TTL in milliseconds. Defaults to 5 minutes. */
  ttlMs?: number

  /**
   * Max number of cached entries. When exceeded, the oldest insertion-order
   * entry is evicted on the next write. Defaults to 50,000.
   */
  maxEntries?: number

  /**
   * App-specific effective-plan-key demotion (see
   * {@link EffectivePlanKeyResolver}). Applied on every cache MISS so the cached
   * hot-path result already reflects the app's plan-key semantics — e.g. an
   * in-app-purchase key with no expiry demoting to free. Defaults to identity.
   * Pass `null` to clear a previously-set resolver back to identity.
   */
  effectivePlanKeyResolver?: EffectivePlanKeyResolver | null

  /**
   * Context-based effective-plan-key resolver receiving the full loaded user
   * row ({@link EffectivePlanKeyContext}). May be synchronous or asynchronous.
   * When configured, takes precedence over `effectivePlanKeyResolver`. Pass
   * `null` to clear.
   */
  resolvePlanKey?: PlanKeyResolver | null

  /**
   * Optional hook invoked whenever {@link invalidateCachedPlanKey} is called,
   * e.g. to broadcast the invalidation to sibling API instances over Redis
   * pub/sub or PostgreSQL `NOTIFY`. Pass `null` to clear.
   */
  onInvalidate?: ((userId: string) => void | Promise<void>) | null

  /**
   * Optional cross-instance invalidation subscriber. Called immediately with an
   * `evict(userId)` callback that evicts the local cache entry and bumps its
   * invalidation epoch without re-triggering `onInvalidate`. Return an
   * unsubscribe function; replacing or passing `null` invokes the previous
   * unsubscribe handle automatically.
   */
  subscribe?: ((evict: (userId: string) => void) => () => void) | null
}

/**
 * Reconfigures the plan cache. Existing entries remain; only future
 * insertions and TTL checks observe the new settings.
 *
 * @param options - Optional overrides for TTL, maxEntries, effective-plan-key
 *   resolver, and cross-instance invalidation hooks.
 */
export const configurePlanCache = (options: PlanCacheOptions = {}): void => {
  if (options.ttlMs != null) ttlMs = options.ttlMs
  if (options.maxEntries != null) maxEntries = options.maxEntries
  if (options.effectivePlanKeyResolver !== undefined) {
    resolveEffective = options.effectivePlanKeyResolver ?? ((planKey) => planKey)
  }
  if (options.resolvePlanKey !== undefined) {
    resolvePlanKeyHook = options.resolvePlanKey
  }
  if (options.onInvalidate !== undefined) {
    onInvalidateHook = options.onInvalidate
  }
  if (options.subscribe !== undefined) {
    if (unsubscribeHook) {
      unsubscribeHook()
      unsubscribeHook = null
    }
    if (options.subscribe) {
      unsubscribeHook = options.subscribe((userId) => {
        bumpUserEpoch(userId)
        cache.delete(userId)
      })
    }
  }
}

/**
 * Drops every cached plan-key entry. Intended for tests and graceful
 * shutdown — production code should not need to call this.
 */
export const clearPlanCache = (): void => {
  globalEpoch += 1
  userEpochs.clear()
  cache.clear()
}

/**
 * Returns the number of currently cached entries. Mainly useful for tests
 * and operational metrics.
 *
 * @returns Current cache size.
 */
export const planCacheSize = (): number => {
  return cache.size
}

/**
 * Resolve the effective plan key for a user, hitting the cache on warm reads
 * and falling back to a DB lookup on cache miss.
 *
 * The effective plan key:
 * - Returns `'anonymous'` for users flagged as anonymous, regardless of stored plan.
 * - Returns `null` for users whose `planExpiresAt` is in the past — callers
 *   should treat this as the default tier.
 * - Returns the stored plan key otherwise (or `null` if none was stored).
 *
 * @param userId - The user ID to look up.
 * @returns The effective plan key, or `null` for default-tier users.
 */
export const getCachedPlanKey = async (userId: string): Promise<string | null> => {
  return (await getCachedPlanState(userId)).planKey
}

/**
 * Resolve a user's effective plan key AND the plan expiry it was derived from,
 * hitting the same cache {@link getCachedPlanKey} uses.
 *
 * Exists because the expiry is already read on every cache miss: a consumer
 * that needs the subscription's period boundary — an allowance that refreshes
 * with the billing period, a renewal countdown — can have it for free instead
 * of issuing its own per-request user lookup, which is precisely the database
 * load this cache was introduced to remove.
 *
 * `planExpiresAt` is the STORED value, not an effective one: it is `null` for
 * anonymous/free users and may be in the past for a plan that has just lapsed
 * (in which case `planKey` is already demoted to `null`).
 *
 * @param userId - The user ID to look up.
 * @returns The effective plan key and the stored plan expiry.
 */
export const getCachedPlanState = async (
  userId: string,
): Promise<{ planKey: string | null; planExpiresAt: string | null }> => {
  const now = Date.now()
  const cached = cache.get(userId)

  if (cached && cached.expiresAt > now) {
    return { planKey: cached.planKey, planExpiresAt: cached.planExpiresAt }
  }

  const startEpoch = getEpoch(userId)
  const user = await findById<UserPlanFields & Record<string, unknown>>('users', userId)

  let planKey: string | null
  if (user?.isAnonymous) {
    planKey = 'anonymous'
  } else {
    planKey = user?.planKey ?? null
    if (planKey && user?.planExpiresAt) {
      const expiresAt = new Date(user.planExpiresAt).getTime()
      if (Number.isFinite(expiresAt) && expiresAt < now) {
        planKey = null
      }
    }
    // Apply the app-specific effective-plan-key demotion (identity by default).
    // Reuses the app's own resolver so the hot path and off-hot-path cannot
    // diverge — e.g. an `apple*`/`google*` IAP key with NO expiry is unverified
    // and demotes to free here. (Anonymous keeps its 'anonymous' key — resolvers
    // only see real plans.)
    const storedExpiresAt = user?.planExpiresAt ?? null
    planKey = resolvePlanKeyHook
      ? await resolvePlanKeyHook({
          planKey,
          planExpiresAt: storedExpiresAt,
          userId,
          user: user ?? null,
        })
      : await resolveEffective(planKey, storedExpiresAt, userId)
  }

  const planExpiresAt = user?.planExpiresAt ?? null

  // Guard against the load-vs-invalidate race: if invalidateCachedPlanKey() or
  // clearPlanCache() ran while this DB lookup / async resolver was in flight,
  // return the resolved value for this call without poisoning the cache.
  if (getEpoch(userId) === startEpoch) {
    if (cache.size >= maxEntries) {
      const firstKey = cache.keys().next().value
      if (firstKey != null) cache.delete(firstKey)
    }
    // [C6-1] Cap the cache entry at the plan's actual expiry, not just the flat TTL: without
    // this, a paid plan that lapses inside a warm window keeps returning the elevated planKey
    // (and its higher tier limits) for up to a full TTL after the subscription ended — there
    // is no event-based invalidation at the expiry instant. A finite future planExpiresAt is a
    // deterministic demotion time; clamp to it so the cache demotes exactly when the plan
    // lapses. (Lapsed plans already resolved to null above; anonymous/no-expiry keep the TTL.)
    let expiresAt = now + ttlMs
    if (planKey && planKey !== 'anonymous' && user?.planExpiresAt) {
      const planExpiry = new Date(user.planExpiresAt).getTime()
      if (Number.isFinite(planExpiry) && planExpiry > now) {
        expiresAt = Math.min(expiresAt, planExpiry)
      }
    }
    cache.set(userId, { planKey, expiresAt, planExpiresAt })
  }

  return { planKey, planExpiresAt }
}

/**
 * Invalidate a single user's cached plan-key entry. Call this immediately
 * after writing a new `planKey` / `planExpiresAt` to the user record (e.g.
 * from a webhook handler) so the next request reflects the change without
 * waiting out the TTL. Also bumps the user's invalidation epoch (preventing
 * an in-flight DB lookup from writing stale data back into the cache) and
 * invokes the configured `onInvalidate` hook for cross-instance propagation.
 *
 * @param userId - The user ID whose cache entry should be evicted.
 */
export const invalidateCachedPlanKey = (userId: string): void => {
  bumpUserEpoch(userId)
  cache.delete(userId)
  if (onInvalidateHook) {
    void Promise.resolve(onInvalidateHook(userId)).catch((_error) => {
      // Cross-instance broadcast is best-effort; local invalidation already succeeded.
    })
  }
}

/**
 * Sweep expired entries from the cache. Safe to call from a recurring
 * cleanup interval; idempotent and O(n) in cache size.
 */
export const sweepExpiredPlanCacheEntries = (): void => {
  const now = Date.now()
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key)
  }
}
