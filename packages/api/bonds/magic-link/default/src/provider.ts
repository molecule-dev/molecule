/**
 * Default implementation of `MagicLinkProvider`.
 *
 * Tokens are 256 random bits from `node:crypto`; the store only ever sees
 * their SHA-256 hash, the stored hash is compared in constant time, and a
 * token is consumed by the store's atomic `consume()`, so it verifies once.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  DEFAULT_MAGIC_LINK_TTL_SECONDS,
  hideMagicLinkToken,
  isSafeMagicLinkRedirect,
  MagicLinkError,
  type MagicLinkInvalidReason,
  type MagicLinkIssued,
  type MagicLinkIssueParams,
  type MagicLinkProvider,
  type MagicLinkVerifyFailure,
  type MagicLinkVerifyResult,
  type MagicLinkVerifySuccess,
  MAX_MAGIC_LINK_TTL_SECONDS,
  normalizeMagicLinkEmail,
  resolveMagicLinkTtl,
  validateMagicLinkRedirect,
} from '@molecule/api-magic-link'

import { createDatabaseStore } from './stores.js'
import {
  generateMagicLinkToken,
  hashMagicLinkToken,
  isMagicLinkTokenFormat,
  tokenHashesMatch,
} from './tokens.js'
import type { DefaultMagicLinkConfig, MagicLinkRecord } from './types.js'

/** Longest accepted `userId`. */
export const MAX_MAGIC_LINK_USER_ID_LENGTH = 255

/** Longest accepted metadata, as JSON text. */
export const MAX_MAGIC_LINK_METADATA_JSON_LENGTH = 16_384

/** Control and invisible format characters: never in a user id. */
const UNSAFE_USER_ID_CHARACTERS = /[\p{Cc}\p{Cf}]/u

/**
 * Checks for a plain object (not an array, `null`, `Date`, class instance, …).
 *
 * @param value - The candidate.
 * @returns `true` for a plain object.
 */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Builds a failed verify result.
 *
 * @param reason - Why the token did not verify.
 * @returns A fresh result object.
 */
const failure = (reason: MagicLinkInvalidReason): MagicLinkVerifyFailure => ({
  valid: false,
  reason,
})

/**
 * Validates an optional user id.
 *
 * @param userId - The value from `issue()`.
 * @returns The id, or `null` when none was given.
 * @throws {MagicLinkError} `invalid_input` when it is not a short, printable, non-empty string.
 */
const parseUserId = (userId: unknown): string | null => {
  if (userId === undefined || userId === null) return null
  if (
    typeof userId !== 'string' ||
    userId.length === 0 ||
    userId.length > MAX_MAGIC_LINK_USER_ID_LENGTH ||
    UNSAFE_USER_ID_CHARACTERS.test(userId)
  ) {
    throw new MagicLinkError(
      'invalid_input',
      `userId must be a non-empty string of at most ${MAX_MAGIC_LINK_USER_ID_LENGTH} printable characters.`,
    )
  }
  return userId
}

/**
 * Validates an optional redirect path. An empty string (an empty form field)
 * means "none", like an omitted one.
 *
 * @param redirectTo - The value from `issue()`.
 * @returns The path, or `null` when none was given.
 * @throws {MagicLinkError} `invalid_redirect` when it is not a safe same-origin path.
 */
const parseRedirectTo = (redirectTo: unknown): string | null => {
  if (redirectTo === undefined || redirectTo === null || redirectTo === '') return null
  return validateMagicLinkRedirect(redirectTo)
}

/**
 * Validates optional metadata and returns a JSON copy of it.
 *
 * @param metadata - The value from `issue()`.
 * @returns A plain JSON copy, or `null` when none was given.
 * @throws {MagicLinkError} `invalid_input` when it is not a small JSON-serializable plain object.
 */
const parseMetadata = (metadata: unknown): Record<string, unknown> | null => {
  if (metadata === undefined || metadata === null) return null
  const refuse = (cause?: unknown): MagicLinkError =>
    new MagicLinkError(
      'invalid_input',
      `metadata must be a plain JSON object of at most ${MAX_MAGIC_LINK_METADATA_JSON_LENGTH} characters.`,
      cause === undefined ? undefined : { cause },
    )
  if (!isPlainObject(metadata)) throw refuse()
  let json: string
  try {
    json = JSON.stringify(metadata)
  } catch (error) {
    // Circular references and BigInt values cannot be stored as JSON.
    throw refuse(error)
  }
  if (json.length > MAX_MAGIC_LINK_METADATA_JSON_LENGTH) throw refuse()
  const copy: unknown = JSON.parse(json)
  if (!isPlainObject(copy)) throw refuse()
  return copy
}

/**
 * Validates `defaultTtlSeconds` from the provider config.
 *
 * @param value - The configured value.
 * @returns The default lifetime in seconds.
 * @throws {Error} When it is not a whole number from 1 to 3600.
 */
const configDefaultTtl = (value: unknown): number => {
  if (value === undefined) return DEFAULT_MAGIC_LINK_TTL_SECONDS
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_MAGIC_LINK_TTL_SECONDS
  ) {
    throw new Error(
      `createProvider(): defaultTtlSeconds must be a whole number from 1 to ${MAX_MAGIC_LINK_TTL_SECONDS}.`,
    )
  }
  return value
}

/**
 * Builds the successful verify result for a consumed link. A stored
 * redirect that is no longer a safe same-origin path (e.g. a row written by
 * hand) is left out.
 *
 * @param record - The consumed link.
 * @returns The result.
 */
const success = (record: MagicLinkRecord): MagicLinkVerifySuccess => {
  const result: MagicLinkVerifySuccess = { valid: true, id: record.id, email: record.email }
  if (record.userId !== null) result.userId = record.userId
  if (record.redirectTo !== null && isSafeMagicLinkRedirect(record.redirectTo)) {
    result.redirectTo = record.redirectTo
  }
  if (record.metadata !== null) result.metadata = record.metadata
  return result
}

/**
 * Creates a magic-link provider.
 *
 * @param config - Optional store and default lifetime.
 * @returns The provider.
 * @throws {Error} When `defaultTtlSeconds` is not a whole number from 1 to 3600.
 */
export const createProvider = (config: DefaultMagicLinkConfig = {}): MagicLinkProvider => {
  const store = config.store ?? createDatabaseStore()
  const defaultTtlSeconds = configDefaultTtl(config.defaultTtlSeconds)

  return {
    name: 'default',

    async issue(params: MagicLinkIssueParams): Promise<MagicLinkIssued> {
      if (!isPlainObject(params)) {
        throw new MagicLinkError('invalid_input', 'issue() needs an object with an email.')
      }
      const email = normalizeMagicLinkEmail(params.email)
      const userId = parseUserId(params.userId)
      const redirectTo = parseRedirectTo(params.redirectTo)
      const ttlSeconds = resolveMagicLinkTtl(params.ttlSeconds, defaultTtlSeconds)
      const metadata = parseMetadata(params.metadata)

      const token = generateMagicLinkToken()
      const createdAt = new Date()
      const record: MagicLinkRecord = {
        id: randomUUID(),
        tokenHash: hashMagicLinkToken(token),
        email,
        userId,
        redirectTo,
        metadata,
        expiresAt: new Date(createdAt.getTime() + ttlSeconds * 1000),
        usedAt: null,
        createdAt,
      }
      await store.insert(record)

      return hideMagicLinkToken({
        id: record.id,
        token,
        email,
        expiresAt: record.expiresAt.toISOString(),
      })
    },

    async verifyAndConsume(token: string): Promise<MagicLinkVerifyResult> {
      if (!isMagicLinkTokenFormat(token)) return failure('invalid')
      const tokenHash = hashMagicLinkToken(token)
      const record = await store.findByTokenHash(tokenHash)
      if (record === null || !tokenHashesMatch(record.tokenHash, tokenHash)) {
        return failure('invalid')
      }
      if (record.usedAt !== null) return failure('used')
      const now = new Date()
      if (record.expiresAt.getTime() <= now.getTime()) return failure('expired')

      if (await store.consume(record.id, now)) return success(record)

      // Lost a race: another call consumed it, or it was revoked or expired meanwhile.
      const current = await store.findByTokenHash(tokenHash)
      if (current === null) return failure('invalid')
      if (current.usedAt !== null) return failure('used')
      if (current.expiresAt.getTime() <= now.getTime()) return failure('expired')
      return failure('invalid')
    },

    async revokeForEmail(email: string): Promise<number> {
      return store.deleteUnusedForEmail(normalizeMagicLinkEmail(email))
    },

    async pruneExpired(): Promise<number> {
      return store.deleteExpired(new Date())
    },
  }
}

/**
 * The default provider: links in the `magic_links` table of the bonded
 * `@molecule/api-database`, 15-minute default lifetime.
 */
export const provider: MagicLinkProvider = createProvider()
