/**
 * In-memory implementation of the rate-limit provider.
 *
 * Uses a fixed-window algorithm with per-scope isolated `Map` stores so an
 * unauthenticated flood against one or many scopes (e.g. `login:acct:*`,
 * `signup:ip:*`) cannot exhaust a global map and deny unrelated routes
 * (`webhook:*`, `resource:*`). IPv6 addresses in IP-keyed buckets are normalized
 * to `/64` prefixes (and IPv4-mapped `::ffff:` addresses to IPv4) by default.
 *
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

import type { MemoryBucket, MemoryRateLimitOptions } from './types.js'

/**
 * Pure-JS IPv4 validator (strict dotted-decimal, no leading zeroes except `'0'`).
 * Avoids `node:net` so `@molecule/api-rate-limit-memory` stays portable across
 * Node, Bun, Deno, and Cloudflare Workers without `nodejs_compat`.
 */
const isIpv4 = (raw: string): boolean => {
  const parts = raw.split('.')
  if (parts.length !== 4) return false
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return false
    if (Number(part) > 255) return false
  }
  return true
}

/** Default window: 60 seconds. */
const DEFAULT_WINDOW_MS = 60_000

/** Default max requests per window. */
const DEFAULT_MAX = 100

/** Default upper bound on simultaneously tracked unscoped keys. */
const DEFAULT_MAX_UNSCOPED_BUCKETS = 10_000

/**
 * Default per-scope ceiling for colon-namespaced keys (e.g. `auth:auth:*`,
 * `login:acct:*`) so an unauthenticated flood against one or more scopes cannot
 * starve unrelated routes.
 */
const DEFAULT_MAX_BUCKETS_PER_SCOPE = 2_000

/** Default maximum number of distinct logical scopes before using an overflow map. */
const DEFAULT_MAX_SCOPES = 256

const UNSCOPED_KEY = '__unscoped__'
const OVERFLOW_SCOPE_KEY = '__overflow__'

/**
 * Parses an IPv6 literal (including `::` compression and trailing embedded IPv4)
 * into eight 16-bit numeric groups.
 *
 * @param raw - Raw IPv6 address string without brackets or zone index.
 * @returns Eight 16-bit groups, or `null` when malformed.
 */
const parseIpv6Groups = (raw: string): number[] | null => {
  const halves = raw.split('::')
  if (halves.length > 2) return null
  const expandSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? ''
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = token.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null
        }
        out.push((octets[0] << 8) | octets[1])
        out.push((octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null
        out.push(Number.parseInt(token, 16))
      }
    }
    return out
  }
  const left = expandSide(halves[0] ?? '')
  const right = halves.length === 2 ? expandSide(halves[1] ?? '') : []
  if (!left || !right) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 0) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/**
 * Detects whether a bare literal (no brackets or `%zone`) is IPv4 (`4`), IPv6
 * (`6`), or not an IP literal (`0`).
 */
const detectIpVersion = (bare: string): 0 | 4 | 6 => {
  if (isIpv4(bare)) return 4
  if (bare.includes(':') && parseIpv6Groups(bare) !== null) return 6
  return 0
}

/**
 * Normalizes a client IP address for rate-limit bucketing:
 * - Strips surrounding `[...]` brackets and IPv6 `%zone` suffixes.
 * - Collapses IPv4-mapped IPv6 addresses (`::ffff:192.0.2.1`) to dotted IPv4.
 * - Masks public/ULA IPv6 addresses to their `/64` prefix (`g0:g1:g2:g3::/64`)
 *   so rotating interface identifiers cannot bypass IP ceilings.
 * - Leaves IPv4 addresses and non-IP strings unchanged.
 *
 * @param raw - Candidate IP literal.
 * @returns Normalized IP key segment.
 */
export const normalizeRateLimitIp = (raw: string): string => {
  const trimmed = raw.trim()
  const bare = (trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed)
    .replace(/%.*$/, '')
    .toLowerCase()
  const kind = detectIpVersion(bare)
  if (kind === 4) return bare
  if (kind !== 6) return raw
  const groups = parseIpv6Groups(bare)
  if (!groups || groups.length !== 8) return bare
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
  }
  return `${g0.toString(16)}:${g1.toString(16)}:${g2.toString(16)}:${g3.toString(16)}::/64`
}

/**
 * Normalizes trailing IP segments inside IP-keyed rate-limit keys
 * (`*:ip:<addr>`, `webhook:<name>:<addr>`, or standalone IP literals).
 *
 * @param rawKey - Unprefixed caller key.
 * @returns Key with any IPv6 / IPv4-mapped IP segment normalized.
 */
const normalizeBucketKey = (rawKey: string): string => {
  const ipTag = /^(.*?:ip:)(.+)$/.exec(rawKey)
  if (ipTag?.[1] && ipTag[2]) {
    return `${ipTag[1]}${normalizeRateLimitIp(ipTag[2])}`
  }
  const webhookTag = /^(webhook:[^:]+:)(.+)$/.exec(rawKey)
  if (webhookTag?.[1] && webhookTag[2]) {
    return `${webhookTag[1]}${normalizeRateLimitIp(webhookTag[2])}`
  }
  const bare = (rawKey.startsWith('[') && rawKey.endsWith(']') ? rawKey.slice(1, -1) : rawKey)
    .replace(/%.*$/, '')
    .toLowerCase()
  if (detectIpVersion(bare) !== 0) {
    return normalizeRateLimitIp(rawKey)
  }
  return rawKey
}

/**
 * Extracts a logical isolation scope prefix for colon-namespaced raw keys
 * (e.g. `login:acct`, `resource:mail:write:actor`, `webhook:mailgun`).
 * Unscoped raw keys (no `:`, or standalone IP literals) return `null` and use
 * the dedicated unscoped store.
 *
 * @param rawKey - The unprefixed bucket key passed by the caller.
 * @returns Logical scope prefix, or `null` for unscoped keys.
 */
export const scopeOfBucketKey = (rawKey: string): string | null => {
  const bare = (rawKey.startsWith('[') && rawKey.endsWith(']') ? rawKey.slice(1, -1) : rawKey)
    .replace(/%.*$/, '')
    .toLowerCase()
  if (detectIpVersion(bare) !== 0) return null
  const actorMarker = /^(.*?:(?:ip|acct|actor|pair)):/.exec(rawKey)
  if (actorMarker?.[1]) return actorMarker[1]
  const first = rawKey.indexOf(':')
  if (first === -1) return null
  const second = rawKey.indexOf(':', first + 1)
  return second === -1 ? rawKey.slice(0, first) : rawKey.slice(0, second)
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
  windowMs: number,
  max: number,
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
 * Creates an isolated in-memory {@link RateLimitProvider} instance with per-scope
 * bucket map isolation and IPv6 `/64` prefix normalization.
 *
 * @param options - Optional defaults for window, max, scope limits, and IPv6 normalization.
 * @returns A fresh {@link RateLimitProvider}.
 */
export const createProvider = (options: MemoryRateLimitOptions = {}): RateLimitProvider => {
  const maxBucketsPerScope = Math.max(
    1,
    options.maxBucketsPerScope ?? DEFAULT_MAX_BUCKETS_PER_SCOPE,
  )
  const maxUnscopedBuckets = Math.max(1, options.maxUnscopedBuckets ?? DEFAULT_MAX_UNSCOPED_BUCKETS)
  const maxScopes = Math.max(1, options.maxScopes ?? DEFAULT_MAX_SCOPES)
  const normalizeIpv6 = options.normalizeIpv6Prefix ?? true

  let config: RateLimitOptions = {
    windowMs: options.windowMs ?? DEFAULT_WINDOW_MS,
    max: options.max ?? DEFAULT_MAX,
    ...(options.keyPrefix !== undefined ? { keyPrefix: options.keyPrefix } : {}),
  }

  const scopes = new Map<string, Map<string, MemoryBucket>>()
  let lastScopeSweepAt = 0

  const normalizeKey = (rawKey: string): string =>
    normalizeIpv6 ? normalizeBucketKey(rawKey) : rawKey

  const resolveKey = (normalizedRawKey: string): string =>
    config.keyPrefix ? `${config.keyPrefix}:${normalizedRawKey}` : normalizedRawKey

  const scopeIdFor = (normalizedRawKey: string): { id: string; isUnscoped: boolean } => {
    const rawScope = scopeOfBucketKey(normalizedRawKey)
    if (rawScope === null) {
      return {
        id: config.keyPrefix ? `${config.keyPrefix}:${UNSCOPED_KEY}` : UNSCOPED_KEY,
        isUnscoped: true,
      }
    }
    return {
      id: config.keyPrefix ? `${config.keyPrefix}:${rawScope}` : rawScope,
      isUnscoped: false,
    }
  }

  const pruneExpiredScopes = (now: number): void => {
    const minSweepIntervalMs = Math.min(1_000, Math.max(1, config.windowMs))
    if (now - lastScopeSweepAt < minSweepIntervalMs) return
    lastScopeSweepAt = now
    for (const [scopeId, store] of scopes) {
      for (const [key, entry] of store) {
        if (now - entry.windowStart >= entry.windowMs) {
          store.delete(key)
        }
      }
      if (store.size === 0) {
        scopes.delete(scopeId)
      }
    }
  }

  const existingStoreFor = (
    normalizedRawKey: string,
    fullKey: string,
  ): { store: Map<string, MemoryBucket>; id: string } | null => {
    const { id } = scopeIdFor(normalizedRawKey)
    const primary = scopes.get(id)
    if (primary?.has(fullKey)) return { store: primary, id }
    const overflow = scopes.get(OVERFLOW_SCOPE_KEY)
    if (overflow?.has(fullKey)) return { store: overflow, id: OVERFLOW_SCOPE_KEY }
    return null
  }

  const storeForWrite = (
    normalizedRawKey: string,
  ): { store: Map<string, MemoryBucket>; id: string; limit: number } => {
    const { id, isUnscoped } = scopeIdFor(normalizedRawKey)
    const limit = isUnscoped ? maxUnscopedBuckets : maxBucketsPerScope
    const existing = scopes.get(id)
    if (existing) return { store: existing, id, limit }
    if (!isUnscoped && scopes.size >= maxScopes) {
      pruneExpiredScopes(Date.now())
    }
    if (isUnscoped || scopes.size < maxScopes) {
      const created = new Map<string, MemoryBucket>()
      scopes.set(id, created)
      return { store: created, id, limit }
    }
    let overflow = scopes.get(OVERFLOW_SCOPE_KEY)
    if (!overflow) {
      overflow = new Map<string, MemoryBucket>()
      scopes.set(OVERFLOW_SCOPE_KEY, overflow)
    }
    return { store: overflow, id: OVERFLOW_SCOPE_KEY, limit: maxBucketsPerScope }
  }

  const deleteBucket = (normalizedRawKey: string, fullKey: string): void => {
    const found = existingStoreFor(normalizedRawKey, fullKey)
    if (!found) return
    found.store.delete(fullKey)
    if (found.store.size === 0) scopes.delete(found.id)
  }

  const getBucket = (
    normalizedRawKey: string,
    fullKey: string,
    windowMs?: number,
    max?: number,
  ): { bucket: MemoryBucket; store?: Map<string, MemoryBucket>; scopeId: string } => {
    const now = Date.now()
    const { id, isUnscoped } = scopeIdFor(normalizedRawKey)
    const limit = isUnscoped ? maxUnscopedBuckets : maxBucketsPerScope
    const existingEntry = existingStoreFor(normalizedRawKey, fullKey)
    const existing = existingEntry?.store.get(fullKey)

    if (existing && now - existing.windowStart < existing.windowMs) {
      return { bucket: existing, store: existingEntry!.store, scopeId: existingEntry!.id }
    }

    if (existing && existingEntry) {
      existingEntry.store.delete(fullKey)
      if (existingEntry.store.size === 0) scopes.delete(existingEntry.id)
    }

    const effectiveWindowMs = windowMs ?? config.windowMs
    const effectiveMax = max ?? config.max
    if (!isUnscoped && !scopes.has(id) && scopes.size >= maxScopes) {
      pruneExpiredScopes(now)
    }
    const targetStore =
      scopes.get(id) ??
      (scopes.size >= maxScopes && !isUnscoped ? scopes.get(OVERFLOW_SCOPE_KEY) : undefined)
    const targetLimit =
      targetStore === scopes.get(OVERFLOW_SCOPE_KEY) && !scopes.has(id) ? maxBucketsPerScope : limit

    if (targetStore && targetStore.size >= targetLimit) {
      // Reclaim expired entries within THIS scope only; unrelated scopes stay untouched.
      let earliestReset = Infinity
      let earliestStart = now
      let earliestWindow = effectiveWindowMs
      let reclaimed = 0
      for (const [key, entry] of targetStore) {
        if (now - entry.windowStart >= entry.windowMs) {
          targetStore.delete(key)
          reclaimed += 1
          continue
        }
        const reset = entry.windowStart + entry.windowMs
        if (reset < earliestReset) {
          earliestReset = reset
          earliestStart = entry.windowStart
          earliestWindow = entry.windowMs
        }
      }
      if (reclaimed === 0 && targetStore.size >= targetLimit) {
        return {
          bucket: {
            consumed: effectiveMax,
            windowStart: earliestStart,
            windowMs: earliestWindow,
            max: effectiveMax,
            scope: isUnscoped ? null : id,
          },
          scopeId: id,
        }
      }
    }

    return {
      bucket: {
        consumed: 0,
        windowStart: now,
        windowMs: effectiveWindowMs,
        max: effectiveMax,
        scope: isUnscoped ? null : id,
      },
      scopeId: id,
    }
  }

  return {
    async check(key: string): Promise<RateLimitResult> {
      const normalized = normalizeKey(key)
      const fullKey = resolveKey(normalized)
      const { bucket } = getBucket(normalized, fullKey)
      const allowed = bucket.consumed < bucket.max
      return buildResult(bucket, allowed, bucket.windowMs, bucket.max)
    },

    async consume(
      key: string,
      cost = 1,
      consumeOptions?: RateLimitConsumeOptions,
    ): Promise<RateLimitResult> {
      if (!Number.isSafeInteger(cost) || cost <= 0) {
        throw new RangeError('Rate limit cost must be a positive safe integer')
      }
      const windowMs = consumeOptions?.windowMs ?? config.windowMs
      const max = consumeOptions?.max ?? config.max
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
      const normalized = normalizeKey(key)
      const fullKey = resolveKey(normalized)
      const { bucket } = getBucket(normalized, fullKey, windowMs, max)
      const effectiveWindowMs = consumeOptions?.windowMs ?? bucket.windowMs
      const effectiveMax = consumeOptions?.max ?? bucket.max

      const wouldExceed = bucket.consumed + cost > effectiveMax
      if (wouldExceed) {
        return buildResult(bucket, false, effectiveWindowMs, effectiveMax)
      }

      bucket.windowMs = effectiveWindowMs
      bucket.max = effectiveMax
      bucket.consumed += cost
      const { store } = storeForWrite(normalized)
      store.set(fullKey, bucket)
      return buildResult(bucket, true, effectiveWindowMs, effectiveMax)
    },

    async reset(key: string): Promise<void> {
      const normalized = normalizeKey(key)
      const fullKey = resolveKey(normalized)
      deleteBucket(normalized, fullKey)
    },

    async getRemaining(key: string): Promise<number> {
      const normalized = normalizeKey(key)
      const fullKey = resolveKey(normalized)
      const { bucket } = getBucket(normalized, fullKey)
      return Math.max(0, bucket.max - bucket.consumed)
    },

    async refund(key: string, cost = 1): Promise<void> {
      if (cost <= 0) {
        return
      }
      if (!Number.isSafeInteger(cost)) throw new RangeError('Refund cost must be a safe integer')
      const normalized = normalizeKey(key)
      const fullKey = resolveKey(normalized)
      // Read the existing bucket directly — never create/refresh one via getBucket,
      // since there's nothing to refund on an unknown or expired window.
      const found = existingStoreFor(normalized, fullKey)
      const bucket = found?.store.get(fullKey)
      if (!bucket || Date.now() - bucket.windowStart >= bucket.windowMs) {
        return
      }
      bucket.consumed = Math.max(0, bucket.consumed - cost)
      if (bucket.consumed === 0) deleteBucket(normalized, fullKey)
    },

    configure(nextOptions: RateLimitOptions): void {
      const next = { ...config, ...nextOptions }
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

/**
 * Default in-memory rate-limit provider singleton.
 *
 * Implements the `RateLimitProvider` interface using a fixed-window algorithm
 * backed by per-scope isolated in-memory `Map` stores.
 */
export const provider: RateLimitProvider = createProvider()
