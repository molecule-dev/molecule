/**
 * Password provider using bcryptjs and supporting an optional native bcrypt peer.
 *
 * @remarks
 * Applications can install the native peer to move expensive password hashing
 * to a libuv threadpool thread while retaining the same cost and stored hashes.
 *
 * @see https://www.npmjs.com/package/bcrypt
 * @see https://www.npmjs.com/package/bcryptjs
 *
 * @module
 */

import bcryptjs from 'bcryptjs'

import { trackBondFailure } from '@molecule/api-analytics'
import type { PasswordProvider } from '@molecule/api-password'

/**
 * The subset of the native `bcrypt` module this provider delegates to.
 *
 * Declared structurally rather than taking the module's own types so that the
 * two implementations are interchangeable here by construction.
 */
export type NativeBcrypt = {
  /** Hashes a plain-text password at the given bcrypt cost. */
  hash(password: string, rounds: number): Promise<string>
  /** Checks a plain-text password against a stored bcrypt hash. */
  compare(password: string, passwordHash: string): Promise<boolean>
}

/**
 * The bcrypt cost factor for a call that passes none: the `SALT_ROUNDS`
 * environment variable, clamped to 10–16, defaulting to 12.
 *
 * The clamp is load-bearing: cost is EXPONENTIAL (each step doubles the work)
 * and bcrypt accepts absurd values without complaint, so a misread
 * `SALT_ROUNDS=32` would hang every signup for hours with no error output, and
 * `SALT_ROUNDS=4` would silently produce weak hashes.
 *
 * @returns The bcrypt cost factor to hash with.
 */
const envSaltRounds = (): number => {
  const rounds = Number(process.env.SALT_ROUNDS)
  return Number.isInteger(rounds) && rounds !== 0 ? Math.min(Math.max(rounds, 10), 16) : 12
}

let nativeLoad: Promise<NativeBcrypt | null> | undefined

/**
 * Resolves the optional native bcrypt peer once per process. Returns null when
 * the peer is absent or its binding cannot load.
 *
 * An installed addon that fails to load produces a warning before falling back.
 *
 * @returns The native module to delegate to, or `null` to use bcryptjs.
 */
export const loadNativeBcrypt = (): Promise<NativeBcrypt | null> => {
  nativeLoad ??= (async (): Promise<NativeBcrypt | null> => {
    // Resolve separately so a missing dependency *inside* an installed addon
    // still produces a diagnostic. An absent optional peer is the default.
    let resolved = false
    try {
      import.meta.resolve('bcrypt')
      resolved = true
      const mod = await import('bcrypt')
      return mod.default ?? mod
    } catch (error) {
      if (
        !resolved &&
        error instanceof Error &&
        'code' in error &&
        error.code === 'ERR_MODULE_NOT_FOUND'
      ) {
        return null
      }
      // The error's MESSAGE, not the error object: this is a degradation notice
      // on a path that is expected on some platforms, and `console.warn(msg, err)`
      // prints a ten-frame Node-internals stack that reads as a crash in the
      // sandbox logs a coding agent is reading. The message is the diagnostic.
      trackBondFailure({
        bond: 'password-bcrypt',
        operation: 'loadNativeBcrypt',
        error: new Error('The installed native bcrypt addon could not be loaded.'),
      })
      console.warn(
        '@molecule/api-password-bcrypt: the native `bcrypt` addon did not load, so hashing fell ' +
          `back to bcryptjs (pure JS): ${error instanceof Error ? error.message : String(error)}. ` +
          'Hashes are identical ($2b$, same cost, same stored format). Hashing now runs on the ' +
          'JavaScript event loop.',
      )
      return null
    }
  })()
  return nativeLoad
}

/**
 * Password provider backed by bcryptjs, or by native bcrypt when installed.
 */
export const provider: PasswordProvider = {
  async hash(password: string, saltRounds: number = envSaltRounds()): Promise<string> {
    if (typeof password !== 'string') {
      throw new TypeError(
        `hash() needs the password as a string, received ${password === null ? 'null' : typeof password}.`,
      )
    }
    if (Buffer.byteLength(password, 'utf8') > 72) {
      throw Object.assign(new RangeError('bcrypt passwords must be at most 72 UTF-8 bytes.'), {
        statusCode: 400,
        errorKey: 'user.error.passwordTooLong',
      })
    }
    if (!Number.isInteger(saltRounds) || saltRounds < 4 || saltRounds > 16) {
      throw new RangeError('Explicit bcrypt cost must be an integer from 4 to 16.')
    }
    const native = await loadNativeBcrypt()
    try {
      return await (native ?? bcryptjs).hash(password, saltRounds)
    } catch (error) {
      trackBondFailure({
        bond: 'password-bcrypt',
        operation: 'hash',
        error: new Error('bcrypt hashing failed.'),
      })
      throw error
    }
  },

  async compare(password: string, passwordHash: string): Promise<boolean> {
    // Both implementations throw when the stored hash is missing — the caller
    // must be able to tell that apart from a wrong password — but they throw
    // their own library's message ('Illegal arguments' vs 'data and hash
    // arguments required'). Name the fault here so the error a consumer sees
    // does not depend on which implementation this process happened to load.
    if (typeof passwordHash !== 'string') {
      throw new TypeError(
        `compare() needs the stored hash as a string, received ${
          passwordHash === null ? 'null' : typeof passwordHash
        }. An account without a password (an OAuth-only row) has to be handled before calling ` +
          'compare() — this is a wiring bug, not a wrong password.',
      )
    }
    if (typeof password !== 'string') {
      return false
    }
    const native = await loadNativeBcrypt()
    try {
      return await (native ?? bcryptjs).compare(password, passwordHash)
    } catch (error) {
      trackBondFailure({
        bond: 'password-bcrypt',
        operation: 'compare',
        error: new Error('bcrypt verification failed.'),
      })
      throw error
    }
  },
}
