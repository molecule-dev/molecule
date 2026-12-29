/**
 * Express-compatible cookies and HMAC signatures for the Hono Fetch server.
 *
 * @example
 * ```typescript
 * import { setCookieParser, setCookieParserFactory } from '@molecule/api-middleware-cookie-parser'
 * import { cookieParserFactory, provider } from '@molecule/api-middleware-cookie-parser-hono'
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
