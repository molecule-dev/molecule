/**
 * In-memory rate-limit provider for molecule.dev.
 *
 * Provides a fixed-window rate limiter backed by an in-memory `Map`.
 * Ideal for development, testing, and single-instance deployments.
 * Each process tracks up to 10,000 active keys. At capacity, requests from
 * new keys are denied until a bucket expires or is released. Checking a key
 * without consuming tokens does not allocate a bucket.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-rate-limit'
 * import { provider } from '@molecule/api-rate-limit-memory'
 *
 * setProvider(provider)
 * provider.configure({ windowMs: 60_000, max: 100 })
 * ```
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
