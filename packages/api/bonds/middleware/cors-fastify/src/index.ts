/**
 * Credentialed CORS middleware for the Fastify server.
 *
 * @example
 * ```typescript
 * import { setCors, setCorsFactory } from '@molecule/api-middleware-cors'
 * import { corsFactory, provider } from '@molecule/api-middleware-cors-fastify'
 *
 * setCors(provider)
 * setCorsFactory(corsFactory)
 * ```
 *
 * @module
 */
export * from './provider.js'
