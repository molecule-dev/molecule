/**
 * Typed error class and masking helper for phone verification.
 *
 * @module
 */

import type { PhoneVerificationErrorCode, PhoneVerificationLimitScope } from './types.js'

const DEFAULT_HTTP_STATUS: Record<PhoneVerificationErrorCode, number> = {
  invalid_phone: 400,
  invalid_code: 400,
  code_expired: 400,
  code_not_found: 400,
  reauth_required: 403,
  phone_in_use: 409,
  too_many_attempts: 429,
  rate_limited: 429,
  change_cooldown: 429,
  delivery_failed: 502,
  not_configured: 503,
}

/**
 * Optional structured metadata attached to a {@link PhoneVerificationError}.
 */
export interface PhoneVerificationErrorOptions {
  /** Override the default HTTP status code mapped from the error code. */
  httpStatus?: number

  /** Seconds until the caller may retry (for rate limits and cooldowns). */
  retryAfterSeconds?: number

  /** Remaining verification attempts before the challenge is invalidated. */
  remainingAttempts?: number

  /** Scope of the rate limit or cooldown that rejected the request, when applicable. */
  limitScope?: PhoneVerificationLimitScope

  /** Sliding-window or cooldown duration in seconds that rejected the request, when applicable. */
  windowSeconds?: number

  /** Underlying error cause, if any. */
  cause?: unknown
}

/**
 * Structured error thrown by phone verification providers for predictable HTTP
 * status mapping and localized client error handling.
 */
export class PhoneVerificationError extends Error {
  /** Machine-readable verification error code. */
  readonly code: PhoneVerificationErrorCode

  /** Suggested HTTP status code for API route handlers. */
  readonly httpStatus: number

  /** Seconds until the caller may retry, when applicable. */
  readonly retryAfterSeconds?: number

  /** Remaining verification attempts on an active challenge, when applicable. */
  readonly remainingAttempts?: number

  /** Scope of the rate limit or cooldown that rejected the request, when applicable. */
  readonly limitScope?: PhoneVerificationLimitScope

  /** Sliding-window or cooldown duration in seconds that rejected the request, when applicable. */
  readonly windowSeconds?: number

  /**
   * Creates a typed phone verification error.
   *
   * @param code - Machine-readable error code.
   * @param message - Human-readable fallback message.
   * @param options - Optional HTTP status override, retry/attempt/limit metadata, and cause.
   */
  constructor(
    code: PhoneVerificationErrorCode,
    message: string,
    options: PhoneVerificationErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'PhoneVerificationError'
    this.code = code
    this.httpStatus = options.httpStatus ?? DEFAULT_HTTP_STATUS[code]
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds
    }
    if (options.remainingAttempts !== undefined) {
      this.remainingAttempts = options.remainingAttempts
    }
    if (options.limitScope !== undefined) {
      this.limitScope = options.limitScope
    }
    if (options.windowSeconds !== undefined) {
      this.windowSeconds = options.windowSeconds
    }
  }
}

/**
 * Type guard checking whether an unknown error is a {@link PhoneVerificationError}.
 *
 * @param error - Unknown thrown value.
 * @returns `true` if `error` is a `PhoneVerificationError`.
 */
export function isPhoneVerificationError(error: unknown): error is PhoneVerificationError {
  return error instanceof PhoneVerificationError
}

/**
 * Masks an E.164 phone number for safe UI display and audit logs while keeping
 * the country prefix and last 4 digits recognizable (e.g. `+1••••••2671`).
 *
 * @param phone - Normalized phone number.
 * @returns Display-safe masked phone number.
 */
export function maskPhoneNumber(phone: string): string {
  const trimmed = phone.trim()
  if (trimmed.length <= 4) {
    return '••••'
  }
  const hasPlus = trimmed.startsWith('+')
  const digits = hasPlus ? trimmed.slice(1) : trimmed
  if (digits.length <= 5) {
    return `${hasPlus ? '+' : ''}${'•'.repeat(Math.max(1, digits.length - 2))}${digits.slice(-2)}`
  }
  const visiblePrefix = digits.slice(0, digits.length >= 11 ? 2 : 1)
  const visibleSuffix = digits.slice(-4)
  const hiddenCount = Math.max(2, digits.length - visiblePrefix.length - visibleSuffix.length)
  return `${hasPlus ? '+' : ''}${visiblePrefix}${'•'.repeat(hiddenCount)}${visibleSuffix}`
}
