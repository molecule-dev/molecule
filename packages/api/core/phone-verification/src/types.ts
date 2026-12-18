/**
 * Type definitions for phone number verification.
 *
 * @module
 */

/**
 * Typed error codes thrown by {@link PhoneVerificationError}.
 */
export type PhoneVerificationErrorCode =
  | 'invalid_phone'
  | 'invalid_code'
  | 'code_expired'
  | 'code_not_found'
  | 'too_many_attempts'
  | 'rate_limited'
  | 'change_cooldown'
  | 'phone_in_use'
  | 'reauth_required'
  | 'delivery_failed'
  | 'not_configured'

/**
 * Scope of a rate-limit or resend-cooldown refusal attached to {@link PhoneVerificationError}.
 */
export type PhoneVerificationLimitScope = 'subject' | 'phone' | 'global' | 'cooldown'

/**
 * Parameters for requesting a new phone verification code.
 */
export interface PhoneVerificationRequestParams {
  /** Stable server-side identifier for the account or user requesting verification. */
  subjectId: string

  /** Raw phone number entered by the user; normalized by the provider before delivery. */
  phone: string

  /**
   * Current verified phone number for the subject, when known by the caller.
   * Providers use this to enforce change cooldowns and re-authentication checks.
   */
  currentPhone?: string | null

  /** Optional current password supplied when re-authentication is required to replace a phone. */
  currentPassword?: string

  /** Optional 2FA code supplied when re-authentication is required to replace a phone. */
  twoFactorCode?: string

  /** Optional client IP address for audit or abuse-prevention hooks. */
  ipAddress?: string

  /** Optional BCP-47 locale hint for formatting the outgoing SMS message. */
  locale?: string

  /** Optional caller-supplied metadata forwarded to custom provider hooks. */
  metadata?: Record<string, unknown>
}

/**
 * Result returned after a phone verification challenge is created and dispatched.
 */
export interface PhoneVerificationRequestResult {
  /** Normalized E.164 phone number that the verification code was sent to. */
  phone: string

  /** Display-safe masked phone number (for example `+1••••••5678`). */
  maskedPhone: string

  /** Exact timestamp when the pending code expires. */
  expiresAt: Date

  /** Lifetime of the pending code in whole seconds. */
  expiresInSeconds: number

  /** Minimum seconds before the subject may request another code. */
  resendAfterSeconds?: number

  /** Provider-assigned delivery identifier (for example an SMS message SID). */
  deliveryId?: string
}

/**
 * Parameters for confirming a pending phone verification code.
 */
export interface PhoneVerificationConfirmParams {
  /** Stable server-side identifier for the account or user confirming verification. */
  subjectId: string

  /** Verification code entered by the user (spaces and dashes are stripped by providers). */
  code: string

  /**
   * Optional phone number expected to match the pending challenge.
   * When supplied, confirmation fails if the pending challenge targets a different number.
   */
  phone?: string
}

/**
 * Result returned when a phone verification code is successfully confirmed.
 */
export interface PhoneVerificationConfirmResult {
  /** Always `true` on successful confirmation. */
  verified: true

  /** Normalized E.164 phone number that was verified. */
  phone: string

  /** Timestamp when verification completed. */
  verifiedAt: Date
}

/**
 * Current phone verification state for a subject.
 */
export interface PhoneVerificationStatus {
  /** Whether the subject has a verified phone number on record in the provider store. */
  verified: boolean

  /** Normalized E.164 verified phone number, when present. */
  phone?: string

  /** Timestamp when the current phone number was verified. */
  verifiedAt?: Date

  /** Normalized E.164 phone number for an active unconfirmed challenge, if any. */
  pendingPhone?: string

  /** Expiration timestamp for the active unconfirmed challenge, if any. */
  pendingExpiresAt?: Date

  /** Timestamp when the phone-change cooldown expires, if currently active. */
  cooldownEndsAt?: Date
}

/**
 * Swappable phone verification provider interface.
 *
 * Concrete bonds (such as `@molecule/api-phone-verification-sms`) implement this
 * interface and register themselves via {@link setProvider}.
 */
export interface PhoneVerificationProvider {
  /**
   * Normalizes and validates a raw phone number into E.164 format.
   *
   * @param raw - User-supplied phone number string.
   * @returns Normalized E.164 phone number (e.g. `+14155552671`).
   * @throws {PhoneVerificationError} With code `'invalid_phone'` when invalid.
   */
  normalizePhone(raw: string): string

  /**
   * Creates a one-time verification challenge, enforces rate limits/cooldowns/re-auth,
   * and delivers the code to the normalized phone number.
   *
   * @param params - Request parameters including `subjectId` and `phone`.
   * @returns Metadata about the dispatched challenge (never the raw code).
   * @throws {PhoneVerificationError} On invalid phone, rate limit, cooldown, conflict, re-auth, or delivery failure.
   */
  requestCode(params: PhoneVerificationRequestParams): Promise<PhoneVerificationRequestResult>

  /**
   * Verifies a user-supplied code against the subject's active pending challenge,
   * enforcing expiration and attempt limits atomically.
   *
   * @param params - Confirmation parameters including `subjectId` and `code`.
   * @returns Verified phone number and verification timestamp.
   * @throws {PhoneVerificationError} On missing, expired, wrong, or exhausted code.
   */
  confirmCode(params: PhoneVerificationConfirmParams): Promise<PhoneVerificationConfirmResult>

  /**
   * Returns the subject's current verification and pending-challenge status.
   *
   * @param subjectId - Stable server-side identifier for the account or user.
   * @returns Current verification status.
   */
  getStatus(subjectId: string): Promise<PhoneVerificationStatus>

  /**
   * Revokes any active pending verification challenge for the subject.
   *
   * @param subjectId - Stable server-side identifier for the account or user.
   */
  revokePending(subjectId: string): Promise<void>
}
