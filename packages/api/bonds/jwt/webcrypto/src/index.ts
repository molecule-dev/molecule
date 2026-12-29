/**
 * Web Crypto HS256 JWT provider for `@molecule/api-jwt`.
 *
 * Signs and verifies session tokens asynchronously via Web Crypto (`jose`) for
 * portable runtimes (Workers, Deno, Bun, and Node.js). Requires a secret of at
 * least 32 UTF-8 bytes; defaults token lifetime to 7 days (`expiresInSeconds`).
 *
 * @example
 * ```typescript
 * import { setAsyncProvider, sign, verify } from '@molecule/api-jwt/session.js'
 * import { createProvider } from '@molecule/api-jwt-webcrypto'
 *
 * setAsyncProvider(
 *   createProvider({
 *     secret: process.env.JWT_SECRET!, // at least 32 UTF-8 bytes
 *     expiresInSeconds: 60 * 60 * 24 * 7,
 *   }),
 * )
 *
 * const token = await sign({ userId: 'u1', deviceId: 'd1' })
 * const claims = await verify(token)
 * console.log(claims)
 * ```
 *
 * @module
 */

export * from './provider.js'
