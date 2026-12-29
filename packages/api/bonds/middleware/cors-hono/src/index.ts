/**
 * Credentialed CORS middleware for the Hono Fetch server.
 *
 * @example
 * ```typescript
 * import { setCors, setCorsFactory } from '@molecule/api-middleware-cors'
 * import { corsFactory, provider } from '@molecule/api-middleware-cors-hono'
 *
 * setCors(provider)
 * setCorsFactory(corsFactory)
 * ```
 *
 * @module
 */

export * from './provider.js'
