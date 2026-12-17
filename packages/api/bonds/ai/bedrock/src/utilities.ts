/**
 * Small helpers shared by the Amazon Bedrock request, response and provider modules.
 *
 * @module
 */

import type { ChatEvent } from '@molecule/api-ai'

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The value to test.
 * @returns `true` for a plain object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Parse a `retry-after` header given in delta-seconds. The HTTP-date form is
 * not used by AWS and yields `undefined` rather than a ~0 ms retry.
 *
 * @param value - The raw header value, or `null` when absent.
 * @returns Whole seconds to wait, or `undefined` when absent or invalid.
 */
export function parseRetryAfterSeconds(value: string | null): number | undefined {
  if (value === null || !/^\s*\d+\s*$/.test(value)) return undefined
  return Number.parseInt(value, 10)
}

/**
 * Wait `ms` milliseconds, ending early when `signal` aborts. A signal that
 * aborted before the wait began resolves at once (an `abort` event fires only
 * once), and the listener is removed when the wait ends normally so a
 * long-lived caller signal does not collect one per retry.
 *
 * @param ms - How long to wait.
 * @param signal - Ends the wait early when it aborts.
 * @returns A promise that resolves when the wait ends.
 */
export function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * The generic, retryable `error` event: a network failure, a stream cut short,
 * or a body that could not be read.
 *
 * @returns The `error` ChatEvent.
 */
export function apiErrorEvent(): ChatEvent {
  return {
    type: 'error',
    message: 'AI service error. Please try again.',
    errorKey: 'ai.error.apiError',
  }
}

/**
 * Map an exception Bedrock reports INSIDE a stream to the client-facing
 * `error` event, by its AWS exception type (never its message text, which is
 * free-form). Throttling and unavailability get their own messages so the
 * consumer's retry recovery can tell them apart.
 *
 * @param exceptionType - The `:exception-type` (or `:error-code`) of the frame, e.g. `throttlingException`.
 * @returns The `error` ChatEvent.
 */
export function streamErrorEvent(exceptionType: string | undefined): ChatEvent {
  const type = exceptionType ?? ''
  const message = /^serviceUnavailable/i.test(type)
    ? 'AI service is temporarily overloaded. Please try again in a moment.'
    : /^(throttling|modelNotReady|serviceQuotaExceeded)/i.test(type)
      ? 'AI rate limit exceeded. Please try again shortly.'
      : 'AI service error. Please try again.'
  return { type: 'error', message, errorKey: 'ai.error.apiError' }
}
