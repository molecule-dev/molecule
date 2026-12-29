/**
 * Portable scrypt password hashing provider for `@molecule/api-password`.
 *
 * Hashes new passwords with memory-hard scrypt (`N=32768, r=8, p=3`) and
 * verifies both scrypt hashes and legacy bcrypt hashes during migration.
 *
 * @example
 * ```typescript
 * import { compare, hash, setProvider } from '@molecule/api-password'
 * import { provider } from '@molecule/api-password-scrypt'
 *
 * setProvider(provider)
 *
 * const digest = await hash('correct-horse-battery-staple')
 * const matches = await compare('correct-horse-battery-staple', digest)
 * console.log(matches)
 * ```
 *
 * @module
 */

export * from './provider.js'
