/**
 * Shared auth-form error resolution helpers.
 *
 * @module
 */

/**
 * Extracts a human-readable error message from a rejected auth request,
 * preferring the caller's custom formatter, then structured API error bodies,
 * then `Error.message`, then the provided localized fallback.
 *
 * @param error - Unknown error thrown by an auth request.
 * @param fallback - Localized fallback string when no specific message exists.
 * @param formatError - Optional caller-provided error formatter.
 * @returns Non-empty display message.
 */
export function resolveAuthError(
  error: unknown,
  fallback: string,
  formatError?: (error: unknown) => string,
): string {
  if (formatError) {
    const formatted = formatError(error)
    if (formatted) return formatted
  }
  if (error && typeof error === 'object') {
    const record = error as {
      response?: { data?: { error?: unknown; message?: unknown } }
      data?: { error?: unknown; message?: unknown }
      message?: unknown
    }
    const bodyError = record.response?.data?.error ?? record.data?.error
    if (typeof bodyError === 'string' && bodyError.trim()) return bodyError.trim()
    const bodyMessage = record.response?.data?.message ?? record.data?.message
    if (typeof bodyMessage === 'string' && bodyMessage.trim()) return bodyMessage.trim()
    if (typeof record.message === 'string' && record.message.trim()) return record.message.trim()
  }
  return fallback
}

/**
 * Detects whether a thrown error indicates a missing or invalid second factor
 * so auth forms can reveal and focus the two-factor token input.
 *
 * @param error - Unknown error thrown by a login or reset request.
 * @returns `true` when the failure refers to the two-factor token.
 */
export function isTwoFactorChallengeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as {
    code?: unknown
    errorKey?: unknown
    response?: { data?: { code?: unknown; errorCode?: unknown; errorKey?: unknown } }
    data?: { code?: unknown; errorCode?: unknown; errorKey?: unknown }
  }
  const codes = [
    record.code,
    record.errorKey,
    record.response?.data?.code,
    record.response?.data?.errorCode,
    record.response?.data?.errorKey,
    record.data?.code,
    record.data?.errorCode,
    record.data?.errorKey,
  ]
  return codes.some(
    (value) =>
      value === 'two_factor_required' ||
      value === 'two_factor_invalid' ||
      value === 'user.error.twoFactorRequired' ||
      value === 'user.twoFactorRequired' ||
      value === 'user.error.invalidTwoFactorToken' ||
      value === 'user.error.tokenRequired',
  )
}
