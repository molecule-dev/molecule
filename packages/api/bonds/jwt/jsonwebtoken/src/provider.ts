/**
 * JWT provider implementation using jsonwebtoken.
 *
 * @see https://www.npmjs.com/package/jsonwebtoken
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'
import jsonwebtoken from 'jsonwebtoken'

import type {
  JSONObject,
  JwtDecodeOptions,
  JwtPayload,
  JwtProvider,
  JwtSignOptions,
  JwtVerifyOptions,
} from '@molecule/api-jwt'

/** Returns whether an algorithm belongs to the supported signature families. */
function isSigningAlgorithm(value: unknown): boolean {
  return typeof value === 'string' && /^(?:HS|RS|PS|ES)(?:256|384|512)$/.test(value)
}

/** JavaScript callers can supply malformed claim restrictions that jsonwebtoken silently ignores. */
function isNonemptyString(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

/**
 * JWT provider backed by the jsonwebtoken library.
 */
export const provider: JwtProvider = {
  sign(payload: JSONObject, options?: JwtSignOptions, privateKey?: string | Buffer): string {
    // Named the way out: X1 flash-m44 called getProvider().sign(payload, opts) and spent
    // its next minute on JWT_PRIVATE_KEY in .env, which was fine.
    if (!privateKey?.length)
      throw new Error(
        'JWT private key is required for signing: call sign() from @molecule/api-jwt, which passes ' +
          'JWT_PRIVATE_KEY, or pass the key as the third argument of getProvider().sign().',
      )
    // Both the options object and the custom header are open to JavaScript callers.
    // Copy only own fields before selecting or forwarding signing parameters.
    const signingOptions = { ...options }
    const header =
      Object.hasOwn(signingOptions, 'header') && signingOptions.header
        ? { ...signingOptions.header }
        : undefined
    const headerAlgorithm = header && Object.hasOwn(header, 'alg') ? header.alg : undefined
    if (header && Object.hasOwn(header, '__proto__')) {
      throw new TypeError('Invalid JWT signing header.')
    }
    const algorithm =
      (Object.hasOwn(signingOptions, 'algorithm') ? signingOptions.algorithm : undefined) ??
      headerAlgorithm ??
      'HS256'
    if (!isSigningAlgorithm(algorithm)) {
      throw new TypeError('JWT signing requires a supported signature algorithm.')
    }
    if (header && Object.hasOwn(header, 'alg') && headerAlgorithm !== algorithm) {
      throw new TypeError('JWT header algorithm must match the signing algorithm.')
    }
    const safeOptions = {
      ...signingOptions,
      ...(header && { header }),
      algorithm,
      allowInsecureKeySizes: false,
      allowInvalidAsymmetricKeyTypes: false,
    }
    return jsonwebtoken.sign(payload, privateKey, safeOptions as jsonwebtoken.SignOptions)
  },

  verify(
    token: string,
    options?: JwtVerifyOptions,
    publicKey?: string | Buffer,
  ): string | JwtPayload {
    if (!publicKey?.length)
      throw new Error(
        'JWT public key is required for verification: call verify() from @molecule/api-jwt, which ' +
          'passes JWT_PUBLIC_KEY, or pass the key as the third argument of getProvider().verify().',
      )
    // Force expiration/notBefore checks — never allow callers to bypass token expiry
    const safeOptions = {
      ...options,
      clockTimestamp: undefined,
      allowInvalidAsymmetricKeyTypes: false,
      ignoreExpiration: false,
      ignoreNotBefore: false,
    }
    if (Object.hasOwn(safeOptions, '__proto__')) {
      throw new TypeError('Invalid JWT verification options.')
    }
    const { algorithms, issuer, audience, subject, maxAge } = safeOptions
    if (
      algorithms !== undefined &&
      (!Array.isArray(algorithms) ||
        !algorithms.length ||
        !Array.from(algorithms).every(isSigningAlgorithm))
    ) {
      throw new TypeError(
        'JWT algorithms must be a non-empty array of supported signature algorithms.',
      )
    }
    for (const [claim, expected] of [
      ['issuer', issuer],
      ['audience', audience],
    ] as const) {
      if (
        expected !== undefined &&
        !isNonemptyString(expected) &&
        !(
          Array.isArray(expected) &&
          expected.length &&
          Array.from(expected).every(isNonemptyString)
        )
      ) {
        throw new TypeError(
          `JWT ${claim} must be a non-empty string or array of non-empty strings.`,
        )
      }
    }
    if (subject !== undefined && !isNonemptyString(subject))
      throw new TypeError('JWT subject must be a non-empty string.')
    if (maxAge !== undefined && !Number.isFinite(maxAge) && !isNonemptyString(maxAge)) {
      throw new TypeError('JWT maxAge must be a finite number or a non-empty duration.')
    }
    // jsonwebtoken skips a numeric zero altogether, but checks a zero-duration string.
    if (maxAge === 0) safeOptions.maxAge = '0s'
    if (
      safeOptions.clockTolerance !== undefined &&
      (!Number.isFinite(safeOptions.clockTolerance) || safeOptions.clockTolerance < 0)
    ) {
      throw new RangeError('JWT clock tolerance must be a finite, non-negative number of seconds.')
    }
    return jsonwebtoken.verify(token, publicKey, safeOptions as jsonwebtoken.VerifyOptions) as
      string | JwtPayload
  },

  decode(token: string, options?: JwtDecodeOptions): string | JwtPayload | null {
    return jsonwebtoken.decode(token, options as jsonwebtoken.DecodeOptions)
  },
}
