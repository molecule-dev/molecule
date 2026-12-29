/**
 * Bounded JSON and URL-encoded body parser provider for the Hono Fetch server.
 *
 * @example
 * ```typescript
 * import { setBodyParser, setJsonParserFactory } from '@molecule/api-middleware-body-parser'
 * import { jsonParserFactory, provider } from '@molecule/api-middleware-body-parser-hono'
 *
 * setBodyParser(provider)
 * setJsonParserFactory(jsonParserFactory)
 * ```
 *
 * @module
 */

export * from './provider.js'
