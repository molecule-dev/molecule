/**
 * Helpers shared by the request, response and transport modules.
 *
 * @module
 */

import type { ChatEvent } from '@molecule/api-ai'

/**
 * Whether a value is a JSON object on the wire (not `null`, not an array).
 *
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parse text as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw text.
 * @returns The parsed value, or `undefined` when the text is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (a gateway's HTML page, plain text) is
    // reported by the caller from the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * The client-facing `error` event for a failure with no more specific message.
 *
 * @returns The `error` ChatEvent to yield.
 */
export function apiErrorEvent(): ChatEvent {
  return {
    type: 'error',
    message: 'AI service error. Please try again.',
    errorKey: 'ai.error.apiError',
  }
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
  const message =
    /insufficient.?balance|credit.?balance|billing|\b402\b|\b230[08]\b|\b2314\b/i.test(detail)
      ? 'AI service is unavailable — provider credit balance too low.'
      : /overload|capacity|unavailable|503|529/i.test(detail)
        ? 'AI service is temporarily overloaded. Please try again in a moment.'
        : /rate.?limit|429|quota/i.test(detail)
          ? 'AI rate limit exceeded. Please try again shortly.'
          : 'AI service error. Please try again.'
  return { type: 'error', message, errorKey: 'ai.error.apiError' }
}
