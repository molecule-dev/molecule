/**
 * Type definitions for `@molecule/api-phone-verification-sms`.
 *
 * @module
 */

import type { DatabasePool } from '@molecule/api-database'
import type { PhoneVerificationRequestParams } from '@molecule/api-phone-verification'
import type { SMSProvider } from '@molecule/api-sms'

/**
 * Sliding-window send rate limit configuration.
 */
export interface PhoneVerificationRateLimit {
  /** Maximum number of verification SMS messages allowed within `windowSeconds`. */
  max: number

  /** Length of the sliding window in seconds. */
  windowSeconds: number
}

/**
 * Persisted pending verification challenge record (never contains the plaintext OTP).
 */
export interface StoredPhoneVerificationChallenge {
  /** Unique challenge identifier. */
  id: string

  /** Subject/user identifier that owns the challenge. */
  subjectId: string

  /** Normalized E.164 phone number targeted by this challenge. */
  phone: string

  /** Random per-challenge salt hex string. */
  codeSalt: string

  /** HMAC-SHA256 digest of the challenge code. */
  codeHash: string

  /** Number of failed verification attempts recorded so far. */
  attempts: number

  /** Maximum allowed failed attempts before invalidation. */
  maxAttempts: number

  /** Expiration timestamp. */
  expiresAt: Date

  /** Creation timestamp. */
  createdAt: Date
}

/**
 * Persisted verified phone record for a subject.
 */
export interface StoredPhoneVerificationRecord {
  /** Subject/user identifier. */
  subjectId: string

  /** Normalized E.164 verified phone number. */
  phone: string

  /** Timestamp when verification completed. */
  verifiedAt: Date
}

/**
 * Result of atomically incrementing failed verification attempts on a challenge.
 */
export interface IncrementAttemptsResult {
  /** Updated failed attempt count after incrementing. */
  attempts: number

  /** `true` when attempts reached `maxAttempts` and the challenge was invalidated. */
  exhausted: boolean
}

/**
 * Swappable persistence interface for pending challenges, send events, and verified records.
 */
export interface PhoneVerificationStore {
  /** Saves a new pending challenge, replacing any prior pending challenge for the same subject. */
  saveChallenge(challenge: StoredPhoneVerificationChallenge): Promise<void>

  /** Retrieves the active pending challenge for a subject, or `null` if none exists. */
  getChallenge(subjectId: string): Promise<StoredPhoneVerificationChallenge | null>

  /**
   * Atomically increments the failed-attempt counter on a challenge. When `attempts >= maxAttempts`,
   * invalidates/deletes the challenge and returns `{ attempts, exhausted: true }`.
   */
  incrementAttempts(challengeId: string, maxAttempts: number): Promise<IncrementAttemptsResult>

  /**
   * Atomically deletes and claims a challenge on successful verification, ensuring single-use
   * semantics even under concurrent requests. Returns `true` only if the challenge existed
   * and was unexpired at `now`.
   */
  consumeChallenge(challengeId: string, now: Date): Promise<boolean>

  /** Deletes all pending challenges for a subject. */
  deleteChallengesForSubject(subjectId: string): Promise<void>

  /**
   * Records a dispatched or reserved verification SMS for sliding-window rate limiting.
   * May return the created event ID so a failed SMS send can roll back its reserved quota slot.
   */
  recordSendEvent(event: { subjectId: string; phone: string; sentAt: Date }): Promise<string | void>

  /**
   * Optional hook to delete a previously recorded send event by ID (for example when
   * rolling back a reserved quota slot after SMS delivery fails).
   */
  deleteSendEvent?(eventId: string): Promise<void>

  /** Counts dispatched verification SMS events matching the optional subject/phone filters since `since`. */
  countSendEvents(filter: { subjectId?: string; phone?: string; since: Date }): Promise<number>

  /** Returns the timestamp of the most recent verification SMS sent for a subject, if any. */
  getLastSendAt(subjectId: string): Promise<Date | null>

  /** Retrieves the subject's latest verified phone record, or `null` if none is stored. */
  getVerifiedRecord(subjectId: string): Promise<StoredPhoneVerificationRecord | null>

  /** Upserts the subject's verified phone record. */
  setVerifiedRecord(subjectId: string, phone: string, verifiedAt: Date): Promise<void>

  /**
   * Optional distributed critical-section helper (for example a database transaction
   * acquiring sorted PostgreSQL `pg_advisory_xact_lock` keys). When provided, the
   * provider wraps atomic read-check-write sequences in this runner so concurrent
   * requests across multiple API instances serialize cleanly.
   */
  withLock?<T>(keys: readonly string[], fn: () => Promise<T>): Promise<T>
}

/**
 * Options for {@link createDatabasePhoneVerificationStore}.
 */
export interface DatabasePhoneVerificationStoreOptions {
  /**
   * Explicit `@molecule/api-database` pool. When omitted, resolves the currently
   * bonded pool lazily via `getPool()`.
   */
  pool?: DatabasePool

  /**
   * Prefix for the three verification tables (`<prefix>_challenges`, `<prefix>_events`,
   * `<prefix>_records`). Defaults to `'phone_verification'`.
   */
  tablePrefix?: string
}

/**
 * Parameters passed to {@link SmsPhoneVerificationConfig.messageTemplate}.
 */
export interface PhoneVerificationMessageParams {
  /** One-time numeric verification code. */
  code: string

  /** Whole-minute expiration lifetime (rounded up). */
  expiresInMinutes: number

  /** Normalized E.164 recipient phone number. */
  phone: string

  /** Optional BCP-47 locale passed by the caller. */
  locale?: string
}

/**
 * Configuration options for {@link createProvider}.
 */
export interface SmsPhoneVerificationConfig {
  /**
   * Explicit SMS provider. When omitted, resolves the currently bonded
   * `@molecule/api-sms` provider at send time.
   */
  sms?: SMSProvider

  /**
   * Persistence store for challenges, rate-limit events, and verified records.
   * Defaults to an in-memory store; pass `createDatabasePhoneVerificationStore()` in production.
   */
  store?: PhoneVerificationStore

  /** Optional sender phone number or alphanumeric sender ID forwarded to `@molecule/api-sms`. */
  from?: string

  /**
   * Server-side HMAC pepper used alongside the per-challenge random salt when hashing OTPs.
   * Falls back to `process.env.PHONE_VERIFICATION_SECRET` or `process.env.JWT_SECRET`.
   */
  hashSecret?: string

  /** Number of numeric digits in generated OTP codes (4 to 10). Defaults to `6`. */
  codeLength?: number

  /** Lifetime of a verification code in seconds. Defaults to `600` (10 minutes). */
  codeTtlSeconds?: number

  /** Maximum failed confirmation attempts before invalidating the challenge. Defaults to `5`. */
  maxAttempts?: number

  /** Minimum seconds between consecutive SMS sends for the same subject. Defaults to `30`. */
  resendCooldownSeconds?: number

  /**
   * Minimum hours a subject must wait before replacing an already-verified phone number.
   * Set to `0` to disable change cooldowns. Defaults to `24`.
   */
  changeCooldownHours?: number

  /**
   * Per-subject send rate limit(s), or `false` to disable.
   * Accepts a single window or an array of windows checked in order (for example hourly and daily).
   * Defaults to `{ max: 3, windowSeconds: 3600 }`.
   */
  perSubjectLimit?: PhoneVerificationRateLimit | readonly PhoneVerificationRateLimit[] | false

  /**
   * Per-destination-phone send rate limit(s), or `false` to disable.
   * Accepts a single window or an array of windows checked in order (for example hourly and daily).
   * Defaults to `{ max: 3, windowSeconds: 3600 }`.
   */
  perPhoneLimit?: PhoneVerificationRateLimit | readonly PhoneVerificationRateLimit[] | false

  /**
   * Global send rate limit(s) across all subjects, or `false` to disable.
   * Accepts a single window or an array of windows checked in order.
   * Defaults to `{ max: 100, windowSeconds: 3600 }`.
   */
  globalLimit?: PhoneVerificationRateLimit | readonly PhoneVerificationRateLimit[] | false

  /** Optional default country calling code (e.g. `'+1'`) for national-format inputs. */
  defaultCountryCode?: string

  /** Strip a leading national `'0'` when `defaultCountryCode` is applied. Defaults to `false`. */
  stripLeadingZero?: boolean

  /** Optional custom phone normalizer (for example wrapping `libphonenumber-js`). */
  normalizePhone?: (raw: string) => string

  /**
   * Optional message formatter for outgoing SMS text.
   * Defaults to `"Your verification code is <code>. It expires in <minutes> minutes."`.
   */
  messageTemplate?: (params: PhoneVerificationMessageParams) => string

  /**
   * Optional re-authentication hook invoked when replacing an already-verified phone number
   * (or on every request when `requireReauthAlways` is `true`). Return `false` to reject with
   * `PhoneVerificationError('reauth_required')`.
   */
  verifyReauth?: (params: PhoneVerificationRequestParams) => Promise<boolean> | boolean

  /** Invoke `verifyReauth` even on first-time phone verification. Defaults to `false`. */
  requireReauthAlways?: boolean

  /**
   * Optional uniqueness check invoked before dispatching an SMS. Return `true` when the
   * normalized phone number is already verified by another account to reject with
   * `PhoneVerificationError('phone_in_use')`.
   */
  checkPhoneInUse?: (phone: string, subjectId: string) => Promise<boolean> | boolean

  /**
   * Optional hook to read the subject's current verified phone record (for example from an
   * application's `users` or `profiles` table). When provided, used instead of
   * `store.getVerifiedRecord(subjectId)` for change-cooldown, re-authentication, and status checks.
   */
  getVerifiedRecord?: (
    subjectId: string,
  ) => Promise<StoredPhoneVerificationRecord | null> | StoredPhoneVerificationRecord | null

  /**
   * Whether `confirmCode` writes the verified phone record to `store.setVerifiedRecord`.
   * Defaults to `true`. Set to `false` when the application persists verified phones solely via
   * `onVerified` into its own tables.
   */
  persistVerifiedRecord?: boolean

  /**
   * Optional callback invoked after atomic code confirmation so the application can update
   * its own user profile columns or emit audit logs.
   */
  onVerified?: (result: {
    subjectId: string
    phone: string
    verifiedAt: Date
  }) => Promise<void> | void

  /**
   * When truthy (`true` or `'log'`) and `process.env.NODE_ENV !== 'production'`, logs the
   * verification code and destination phone via `getLogger().info(...)` instead of throwing
   * `not_configured` (HTTP 503) when no `sms` option or bonded `@molecule/api-sms` provider exists.
   * Never takes effect in production. Defaults to `false`.
   */
  devFallback?: boolean | 'log'

  /** Optional clock injection for deterministic testing. Defaults to `() => new Date()`. */
  now?: () => Date
}
