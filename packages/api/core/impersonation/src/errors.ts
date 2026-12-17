/**
 * Typed error class for impersonation providers.
 *
 * @module
 */

import type { ImpersonationErrorCode } from './types.js'

const DEFAULT_HTTP_STATUS: Record<ImpersonationErrorCode, number> = {
  invalid_request: 400,
  reason_required: 400,
  reason_too_long: 400,
  invalid_ttl: 400,
  roles_required: 500,
  self_impersonation: 403,
  nested_impersonation: 403,
  protected_target: 403,
  actor_not_allowed: 403,
  audit_unavailable: 503,
}

/**
 * Optional metadata attached to an {@link ImpersonationError}.
 */
export interface ImpersonationErrorOptions {
  /** Override the HTTP status mapped from the error code. */
  httpStatus?: number

  /** Underlying error, if any. */
  cause?: unknown
}

/**
 * Error thrown by impersonation providers when a request is malformed or
 * refused by policy. Route handlers respond with `error.httpStatus` and map
 * `error.code` to their own user-facing copy.
 */
export class ImpersonationError extends Error {
  /** Machine-readable reason the call was refused. */
  readonly code: ImpersonationErrorCode

  /** Suggested HTTP status for API route handlers. */
  readonly httpStatus: number

  /**
   * Creates a typed impersonation error.
   *
   * @param code - Machine-readable error code.
   * @param message - Developer-facing description of what was refused and why.
   * @param options - Optional HTTP status override and cause.
   */
  constructor(
    code: ImpersonationErrorCode,
    message: string,
    options: ImpersonationErrorOptions = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'ImpersonationError'
    this.code = code
    this.httpStatus = options.httpStatus ?? DEFAULT_HTTP_STATUS[code]
  }
}

/**
 * Type guard checking whether an unknown thrown value is an {@link ImpersonationError}.
 * Also recognizes one thrown by a second installed copy of this package (where
 * `instanceof` fails) by its name, code and status.
 *
 * @param error - Unknown thrown value.
 * @returns `true` if `error` is an `ImpersonationError`.
 */
export function isImpersonationError(error: unknown): error is ImpersonationError {
  if (error instanceof ImpersonationError) {
    return true
  }
  if (!(error instanceof Error) || error.name !== 'ImpersonationError') {
    return false
  }
  const { code, httpStatus } = error as Error & { code?: unknown; httpStatus?: unknown }
  return (
    typeof code === 'string' &&
    Object.prototype.hasOwnProperty.call(DEFAULT_HTTP_STATUS, code) &&
    typeof httpStatus === 'number'
  )
}
