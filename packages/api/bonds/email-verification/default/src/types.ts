/**
 * Store contract and configuration types for the default email verification provider.
 *
 * @module
 */

import type { EmailVerificationPurpose } from '@molecule/api-email-verification'

/**
 * One verification token as persisted. Holds the SHA-256 hash of the token,
 * never the token itself. Every timestamp is epoch milliseconds.
 */
export interface StoredEmailVerification {
  /** Record id (a random UUID). */
  id: string

  /** The user the token was issued for. */
  userId: string

  /** The address the token verifies. */
  email: string

  /** What the token proves. */
  purpose: EmailVerificationPurpose

  /** Lowercase hex SHA-256 of the raw token (64 characters). */
  tokenHash: string

  /** When the token was issued. */
  createdAt: number

  /** When the token stops verifying. */
  expiresAt: number

  /** When the token was consumed, or `null` while unused. */
  usedAt: number | null

  /** When a newer token of the same user and purpose replaced it, or `null`. */
  supersededAt: number | null
}

/**
 * Persistence for verification tokens. A record is PENDING while both
 * `usedAt` and `supersededAt` are `null`.
 *
 * The provider relies on two guarantees: {@link consume} changes a record only
 * if it is still pending and unexpired (so exactly one concurrent caller wins),
 * and {@link insertAndSupersede} never leaves an older pending record of the
 * same user and purpose behind once it resolves (atomically where the backend
 * has transactions; {@link hasNewerPending} covers the rest).
 */
export interface EmailVerificationStore {
  /**
   * Marks every pending record with the same `userId` and `purpose` as
   * superseded at `record.createdAt`, then inserts `record` — in one
   * transaction where the backend supports it.
   *
   * @param record - The new, pending record.
   */
  insertAndSupersede(record: StoredEmailVerification): Promise<void>

  /**
   * Looks up a record by token hash.
   *
   * @param tokenHash - Lowercase hex SHA-256 of a token.
   * @returns The record, or `null` when there is none.
   */
  findByTokenHash(tokenHash: string): Promise<StoredEmailVerification | null>

  /**
   * Reports whether another pending record of the same user and purpose was
   * issued after `record` (later `createdAt`, ties broken by the greater `id`).
   * Two concurrent `issue()` calls can both commit before either sees the
   * other; this check makes sure only the newest of them ever verifies.
   *
   * @param record - The record about to be consumed.
   * @returns `true` if a newer pending record exists.
   */
  hasNewerPending(record: StoredEmailVerification): Promise<boolean>

  /**
   * Marks a record used at `now` if — and only if — it is still pending and
   * `expiresAt > now`, as one atomic operation.
   *
   * @param id - The record id.
   * @param now - The current time.
   * @returns `true` if this call consumed the record.
   */
  consume(id: string, now: number): Promise<boolean>

  /**
   * Marks a record superseded at `now` if it is still pending.
   *
   * @param id - The record id.
   * @param now - The current time.
   */
  markSuperseded(id: string, now: number): Promise<void>

  /**
   * Deletes a user's records — every record of `purpose`, or of all purposes
   * when `purpose` is `undefined`.
   *
   * @param userId - The user whose records to delete.
   * @param purpose - Only delete records of this purpose, or all when `undefined`.
   * @param now - The current time, to count the still-redeemable records.
   * @returns How many of the deleted records were pending and unexpired.
   */
  deleteForUser(
    userId: string,
    purpose: EmailVerificationPurpose | undefined,
    now: number,
  ): Promise<number>

  /**
   * Deletes every record with `expiresAt <= now`, used or not.
   *
   * @param now - The current time.
   * @returns How many records were deleted.
   */
  deleteExpired(now: number): Promise<number>
}

/**
 * Options for {@link createDatabaseEmailVerificationStore}.
 */
export interface DatabaseEmailVerificationStoreOptions {
  /**
   * Table holding the records. Defaults to `'email_verifications'`, the table
   * the shipped `src/__setup__/email-verifications.sql` creates; for another
   * name, run `getEmailVerificationMigrationSql(table)` in a migration.
   */
  table?: string
}

/**
 * Options for {@link createProvider}.
 */
export interface EmailVerificationProviderOptions {
  /**
   * Where tokens are stored. Defaults to the bonded `@molecule/api-database`
   * pool once one is bonded, and to process memory until then (with a warning
   * in production: memory does not survive restarts or span instances).
   */
  store?: EmailVerificationStore

  /**
   * Default token lifetime in seconds, used when `issue()` gets no
   * `ttlSeconds`. Defaults to 86 400 (24 hours); at most 30 days.
   */
  ttlSeconds?: number
}
