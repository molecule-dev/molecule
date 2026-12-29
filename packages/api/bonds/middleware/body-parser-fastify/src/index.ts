/**
 * Bounded JSON, URL-encoded, raw, and multipart body parsing for the Fastify server.
 *
 * @example
 * ```typescript
 * import {
 *   setBodyParser,
 *   setJsonParserFactory,
 *   setUploadParserFactory,
 * } from '@molecule/api-middleware-body-parser'
 * import {
 *   jsonParserFactory,
 *   provider,
 *   uploadParserFactory,
 * } from '@molecule/api-middleware-body-parser-fastify'
 *
 * setBodyParser(provider)
 * setJsonParserFactory(jsonParserFactory)
 * setUploadParserFactory(uploadParserFactory)
 * ```
 *
 * @module
 */
export * from './provider.js'
export * from './types.js'
export * from './upload-parser.js'
