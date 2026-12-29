/**
 * Web Crypto AES-256-GCM encryption provider for `@molecule/api-encryption`.
 *
 * Works in Node.js, Cloudflare Workers, Deno, and Bun using `crypto.subtle`
 * with a wire format compatible with `@molecule/api-encryption-aes`.
 *
 * @example
 * ```typescript
 * import { decrypt, encrypt, setProvider } from '@molecule/api-encryption'
 * import { createProvider } from '@molecule/api-encryption-webcrypto'
 *
 * const provider = createProvider({
 *   key: process.env.ENCRYPTION_KEY!, // 64-char hex string (256-bit key)
 *   keyVersion: 1,
 * })
 * setProvider(provider)
 *
 * const sealed = await encrypt('sensitive-value', 'user:123')
 * const plain = await decrypt(sealed, 'user:123')
 * console.log(plain)
 * ```
 *
 * @module
 */

export * from './provider.js'
