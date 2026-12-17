/**
 * The default `EmailVerificationProvider`: hashed single-use tokens on a
 * pluggable {@link EmailVerificationStore}.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  type EmailVerificationFailureReason,
  type EmailVerificationProvider,
  type EmailVerificationPurpose,
  isEmailVerificationPurpose,
  type IssuedVerification,
  type IssueVerificationParams,
  type VerifyEmailResult,
} from '@molecule/api-email-verification'

import { createAutoEmailVerificationStore } from './auto-store.js'
import { generateToken, hashToken, isWellFormedToken, tokenHashMatches } from './tokens.js'
import type {
  EmailVerificationProviderOptions,
  EmailVerificationStore,
  StoredEmailVerification,
} from './types.js'

/** Default token lifetime: 24 hours. */
export const DEFAULT_TTL_SECONDS = 86_400

/** Longest accepted token lifetime: 30 days. */
export const MAX_TTL_SECONDS = 30 * 86_400

/** Longest accepted address (RFC 5321 path limit). */
const MAX_EMAIL_LENGTH = 254

/** Longest accepted user id (the `user_id` column width). */
const MAX_USER_ID_LENGTH = 255

/** One `@`, a non-empty local part and domain, no whitespace or control/format characters. */
const EMAIL_SHAPE = /^[^\s@\p{Cc}\p{Cf}]+@[^\s@\p{Cc}\p{Cf}]+$/u

/**
 * Validates a token lifetime.
 *
 * @param value - The lifetime in seconds.
 * @param label - The option name, for the error message.
 * @returns The same value.
 * @throws {RangeError} If it is not a whole number of seconds from 1 to {@link MAX_TTL_SECONDS}.
 */
function validateTtl(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_TTL_SECONDS
  ) {
    throw new RangeError(
      `${label} must be a whole number of SECONDS from 1 to ${MAX_TTL_SECONDS} (30 days); got ${String(value)}.`,
    )
  }
  return value
}

/**
 * Validates a user id.
 *
 * @param value - The user id.
 * @returns The same value.
 * @throws {TypeError} If it is not a non-blank string of at most 255 characters.
 */
function validateUserId(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.length > MAX_USER_ID_LENGTH) {
    throw new TypeError(
      `userId must be a non-blank string of at most ${MAX_USER_ID_LENGTH} characters.`,
    )
  }
  return value
}

/**
 * Validates an address. It is stored exactly as given — normalize it (trim,
 * lowercase the domain) the same way your users table does before calling.
 *
 * @param value - The address.
 * @returns The same value.
 * @throws {TypeError} If it is not a plausible address of at most 254 characters.
 */
function validateEmail(value: unknown): string {
  if (typeof value !== 'string' || value.length > MAX_EMAIL_LENGTH || !EMAIL_SHAPE.test(value)) {
    // The value is deliberately left out of the message: thrown errors get logged.
    throw new TypeError(
      `email must be one address (local@domain) of at most ${MAX_EMAIL_LENGTH} characters with no spaces or control characters — trim it first.`,
    )
  }
  return value
}

/**
 * Validates a purpose.
 *
 * @param value - The purpose.
 * @returns The same value.
 * @throws {TypeError} If it is not `'signup'` or `'email_change'`.
 */
function validatePurpose(value: unknown): EmailVerificationPurpose {
  if (!isEmailVerificationPurpose(value)) {
    throw new TypeError(
      `purpose must be 'signup' or 'email_change'; got ${JSON.stringify(String(value))}.`,
    )
  }
  return value
}

/**
 * Why a record cannot be consumed at `now`, or `null` if it can.
 *
 * @param record - The record.
 * @param now - The current time.
 * @returns The failure reason, or `null`.
 */
function failureOf(
  record: StoredEmailVerification,
  now: number,
): EmailVerificationFailureReason | null {
  if (record.usedAt !== null) return 'used'
  if (record.supersededAt !== null) return 'superseded'
  if (record.expiresAt <= now) return 'expired'
  return null
}

/**
 * A rejected verification.
 *
 * @param reason - Why the token was rejected.
 * @returns The result.
 */
const rejected = (reason: EmailVerificationFailureReason): VerifyEmailResult => ({
  valid: false,
  reason,
})

/**
 * Creates the default email verification provider.
 *
 * - `issue()` draws 256 bits from `randomBytes(32)` (base64url, 43 characters),
 *   stores only `SHA-256(token)`, and supersedes the user's earlier pending
 *   tokens of the same purpose in the same transaction as the insert.
 * - `verify()` rejects malformed input without a lookup, finds the record by
 *   hash and re-checks it with `timingSafeEqual`, rejects it if a newer token
 *   of the same user and purpose exists, and consumes it with one atomic
 *   conditional update — exactly one concurrent caller gets `valid: true`.
 *
 * @param options - Optional store and default TTL.
 * @returns A provider to pass to `setProvider()`.
 * @throws {RangeError} If `options.ttlSeconds` is out of range.
 */
export function createProvider(
  options: EmailVerificationProviderOptions = {},
): EmailVerificationProvider {
  const defaultTtl = validateTtl(options.ttlSeconds ?? DEFAULT_TTL_SECONDS, 'ttlSeconds')
  const store: EmailVerificationStore = options.store ?? createAutoEmailVerificationStore()

  return {
    name: 'default',

    async issue(params: IssueVerificationParams): Promise<IssuedVerification> {
      const userId = validateUserId(params.userId)
      const email = validateEmail(params.email)
      const purpose = validatePurpose(params.purpose ?? 'signup')
      const ttl = validateTtl(params.ttlSeconds ?? defaultTtl, 'ttlSeconds')

      const token = generateToken()
      const now = Date.now()
      const record: StoredEmailVerification = {
        id: randomUUID(),
        userId,
        email,
        purpose,
        tokenHash: hashToken(token).toString('hex'),
        createdAt: now,
        expiresAt: now + ttl * 1000,
        usedAt: null,
        supersededAt: null,
      }
      await store.insertAndSupersede(record)

      return {
        id: record.id,
        token,
        userId,
        email,
        purpose,
        expiresAt: new Date(record.expiresAt).toISOString(),
      }
    },

    async verify(token: string): Promise<VerifyEmailResult> {
      const candidate: unknown = typeof token === 'string' ? token.trim() : token
      if (!isWellFormedToken(candidate)) return rejected('invalid')

      const digest = hashToken(candidate)
      const record = await store.findByTokenHash(digest.toString('hex'))
      if (
        !record ||
        !tokenHashMatches(record.tokenHash, digest) ||
        !isEmailVerificationPurpose(record.purpose)
      ) {
        return rejected('invalid')
      }

      const now = Date.now()
      const failure = failureOf(record, now)
      if (failure) return rejected(failure)

      if (await store.hasNewerPending(record)) {
        await store.markSuperseded(record.id, now)
        return rejected('superseded')
      }

      if (await store.consume(record.id, now)) {
        return { valid: true, userId: record.userId, email: record.email, purpose: record.purpose }
      }

      // Another caller changed the record between the read and the update.
      const current = await store.findByTokenHash(record.tokenHash)
      return rejected((current && failureOf(current, now)) ?? 'invalid')
    },

    async revokeForUser(userId: string, purpose?: EmailVerificationPurpose): Promise<number> {
      return store.deleteForUser(
        validateUserId(userId),
        purpose === undefined ? undefined : validatePurpose(purpose),
        Date.now(),
      )
    },

    async pruneExpired(): Promise<number> {
      return store.deleteExpired(Date.now())
    },
  }
}

/**
 * The default provider: 24-hour tokens on the auto-selecting store (the
 * bonded `@molecule/api-database` pool, or memory until one is bonded).
 */
export const provider: EmailVerificationProvider = createProvider()
