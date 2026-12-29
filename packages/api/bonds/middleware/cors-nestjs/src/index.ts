/**
 * Credentialed CORS middleware for the NestJS server.
 *
 * @example
 * ```typescript
 * import { setCors, setCorsFactory } from '@molecule/api-middleware-cors'
 * import { corsFactory, provider } from '@molecule/api-middleware-cors-nestjs'
 *
 * setCors(provider)
 * setCorsFactory(corsFactory)
 * ```
 *
 * @module
 */
export * from './provider.js'
