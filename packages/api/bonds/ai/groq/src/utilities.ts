/**
 * Helpers shared by the Groq transport, request builder and response parsers.
 *
 * @module
 */

import type { ChatEvent } from '@molecule/api-ai'

import type { GroqApiError } from './errors.js'

/** The i18n key every vendor-failure `error` event carries. */
const API_ERROR_KEY = 'ai.error.apiError'

/** The client message for a failure with no more specific explanation. */
const GENERIC_MESSAGE = 'AI service error. Please try again.'

/** The client message for an overloaded or unavailable upstream. */
const OVERLOADED_MESSAGE = 'AI service is temporarily overloaded. Please try again in a moment.'

/** The client message for a rate-limited request. */
const RATE_LIMIT_MESSAGE = 'AI rate limit exceeded. Please try again shortly.'

/** How Groq words a prompt that does not fit the model's context window. */
const CONTEXT_LENGTH_PATTERN =
  /context.*(length|window)|maximum context|too many tokens|prompt is too long|reduce the length/i

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object that is not `null`.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * The sanitized `error` event for a failure the client can only retry.
 *
 * @returns The `error` ChatEvent to yield.
 */
export function apiErrorEvent(): ChatEvent {
  return { type: 'error', message: GENERIC_MESSAGE, errorKey: API_ERROR_KEY }
}

/**
 * Map a mid-stream error's code/type/message to the client-facing `error`
 * event. Overload and rate-limit errors get their own messages so the
 * consumer's retry recovery can tell them apart from other failures.
 *
 * @param detail - The upstream error's code/type and message, joined.
 * @returns The `error` ChatEvent to yield.
 */
export function streamErrorEvent(detail: string): ChatEvent {
  const message = /overload|capacity|unavailable|498|503|529/i.test(detail)
    ? OVERLOADED_MESSAGE
    : /rate.?limit|429|quota/i.test(detail)
      ? RATE_LIMIT_MESSAGE
      : GENERIC_MESSAGE
  return { type: 'error', message, errorKey: API_ERROR_KEY }
}

/**
 * Map a rejected Groq response to the client-facing `error` event. The message
 * never repeats Groq's own text, which can name the account, its limits or the
 * key that failed.
 *
 * @param error - The rejected response.
 * @returns The `error` ChatEvent to yield.
 */
export function httpErrorEvent(error: GroqApiError): ChatEvent {
  const { status } = error
  const detail = `${error.code ?? ''} ${error.body?.message ?? ''}`
  const message =
    status === 429
      ? RATE_LIMIT_MESSAGE
      : status === 401 || status === 403
        ? 'AI service configuration error.'
        : status === 413 || (status === 400 && CONTEXT_LENGTH_PATTERN.test(detail))
          ? "Conversation too long for the model's context window."
          : status === 400 || status === 404 || status === 422
            ? 'AI request was invalid — check the model and request parameters.'
            : status === 498 || status === 502 || status === 503
              ? OVERLOADED_MESSAGE
              : GENERIC_MESSAGE
  return { type: 'error', message, errorKey: API_ERROR_KEY }
}

/**
 * Parse a `retry-after` header: delta-seconds (Groq's form) or an HTTP-date.
 *
 * @param header - The header value, or `null` when the response had none.
 * @param now - The current time in milliseconds.
 * @returns The seconds to wait, or `undefined` when the header is absent or unreadable.
 */
export function parseRetryAfterSeconds(
  header: string | null,
  now: number = Date.now(),
): number | undefined {
  const value = header?.trim()
  if (!value) return undefined
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value)
  if (/^-/.test(value)) return undefined
  const date = Date.parse(value)
  return Number.isNaN(date) ? undefined : Math.max(0, (date - now) / 1000)
}

/**
 * Wait for a retry delay, ending early when the signal aborts.
 *
 * A signal that aborted before the wait began never fires another `abort`
 * event, so it resolves at once instead of sitting out the whole delay. The
 * listener is removed when the timer fires: a caller signal reused across
 * requests would otherwise collect one dead listener per retry.
 *
 * @param delayMs - How long to wait, in milliseconds.
 * @param signal - The signal that ends the wait early.
 * @returns A promise that resolves when the delay elapsed or the signal aborted.
 */
export function waitForRetry(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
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
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
