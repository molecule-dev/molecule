/**
 * In-memory rate-limit provider for molecule.dev.
 *
 * Provides a fixed-window rate limiter backed by per-scope isolated in-memory
 * `Map` stores so flooding one or more unauthenticated scopes cannot starve
 * unrelated routes. Normalizes IPv6 `/64` prefixes and IPv4-mapped addresses in
 * IP-keyed buckets by default. Use `createProvider()` to customize per-scope
 * caps or create independent instances.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-rate-limit'
 * import { createProvider, provider } from '@molecule/api-rate-limit-memory'
 *
 * setProvider(provider)
 * provider.configure({ windowMs: 60_000, max: 100 })
 * // Or with custom per-scope ceilings:
 * setProvider(createProvider({ maxBucketsPerScope: 5_000, maxScopes: 128 }))
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
