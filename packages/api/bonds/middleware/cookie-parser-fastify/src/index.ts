/**
 * Express-compatible cookies and HMAC signatures for the Fastify server.
 *
 * @example
 * ```typescript
 * import { setCookieParser, setCookieParserFactory } from '@molecule/api-middleware-cookie-parser'
 * import { cookieParserFactory, provider } from '@molecule/api-middleware-cookie-parser-fastify'
 *
 * setCookieParser(provider)
 * setCookieParserFactory(cookieParserFactory)
 * ```
 *
 * @module
 */
export * from './provider.js'
export * from './serialize.js'
export * from './types.js'
