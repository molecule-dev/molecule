/**
 * Internal parsing helpers shared by the provider and the webhook verifier:
 * narrowing Telnyx JSON into typed records and mapping Telnyx statuses onto
 * the core `SMSStatus`. Not re-exported from the package barrel.
 *
 * @module
 */

import type { SMSStatus } from '@molecule/api-sms'

import type {
  TelnyxErrorBody,
  TelnyxErrorObject,
  TelnyxMessage,
  TelnyxMessageRecipient,
} from './types.js'

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses text as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw text.
 * @returns The parsed value, or `undefined` when the text is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller through the raw text, so nothing to log here.
    return undefined
  }
}

/**
 * Reads a non-empty string field.
 *
 * @param value - The field value.
 * @returns The string, or `undefined` when absent, empty or not a string.
 */
const str = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

/**
 * Narrows one Telnyx error object; codes arrive as strings but are accepted as numbers too.
 *
 * @param value - One entry of an `errors` array.
 * @returns The typed error object.
 */
const toErrorObject = (value: Record<string, unknown>): TelnyxErrorObject => ({
  code: typeof value.code === 'number' ? String(value.code) : str(value.code),
  title: str(value.title),
  detail: str(value.detail),
})

/**
 * Narrows an `errors` array, dropping entries that are not objects.
 *
 * @param value - The `errors` field.
 * @returns The typed errors (empty when absent).
 */
const toErrorList = (value: unknown): TelnyxErrorObject[] =>
  Array.isArray(value) ? value.filter(isRecord).map(toErrorObject) : []

/**
 * Narrows a parsed Telnyx error response to `{ errors: [...] }`.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when it carried no `errors` array.
 */
export const toErrorBody = (parsed: unknown): TelnyxErrorBody | undefined =>
  isRecord(parsed) && Array.isArray(parsed.errors)
    ? { errors: toErrorList(parsed.errors) }
    : undefined

/**
 * Formats Telnyx errors as one line: `"<code>: <detail or title>"` joined by `; `.
 *
 * @param errors - The errors to format.
 * @returns The formatted text (empty when there is nothing to report).
 */
export const formatTelnyxErrors = (errors: TelnyxErrorObject[]): string =>
  errors
    .map((error) => {
      const text = error.detail ?? error.title
      if (error.code && text) return `${error.code}: ${text}`
      return error.code ?? text ?? ''
    })
    .filter(Boolean)
    .join('; ')

/**
 * Narrows a Telnyx message record (`data` of a messages response, `payload`
 * of a `message.*` webhook). `from` arrives as `{ phone_number }` on records
 * and is flattened to the number.
 *
 * @param value - The candidate record.
 * @returns The typed message, or `undefined` when it has no id.
 */
export const toTelnyxMessage = (value: unknown): TelnyxMessage | undefined => {
  if (!isRecord(value)) return undefined
  const id = str(value.id)
  if (!id) return undefined
  const to: TelnyxMessageRecipient[] = Array.isArray(value.to)
    ? value.to.filter(isRecord).map((recipient) => ({
        phone_number: str(recipient.phone_number),
        status: str(recipient.status),
      }))
    : []
  return {
    id,
    direction: str(value.direction),
    type: str(value.type),
    from: isRecord(value.from) ? str(value.from.phone_number) : str(value.from),
    to,
    text: str(value.text),
    errors: toErrorList(value.errors),
    sent_at: str(value.sent_at),
    completed_at: str(value.completed_at),
  }
}

/**
 * Maps a Telnyx recipient status onto the core status. `delivery_unconfirmed`
 * (the carrier never confirmed) counts as `sent`; `expired` and both failure
 * statuses count as `failed`; unknown values stay `queued`.
 *
 * @param status - The Telnyx status string.
 * @returns The normalized core status.
 */
export const normalizeTelnyxStatus = (status: string | undefined): SMSStatus['status'] => {
  switch (status) {
    case 'scheduled':
    case 'queued':
      return 'queued'
    case 'sending':
    case 'sent':
    case 'delivery_unconfirmed':
      return 'sent'
    case 'delivered':
      return 'delivered'
    case 'sending_failed':
    case 'delivery_failed':
    case 'expired':
      return 'failed'
    default:
      return 'queued'
  }
}

/**
 * Builds the core `SMSStatus` for a message record. `deliveredAt` is set only
 * for a delivered message (from `completed_at`), `error` only when Telnyx
 * reported errors.
 *
 * @param message - The Telnyx message record.
 * @returns The normalized status.
 */
export const toSMSStatus = (message: TelnyxMessage): SMSStatus => {
  const status: SMSStatus = {
    id: message.id,
    status: normalizeTelnyxStatus(message.to[0]?.status),
  }
  if (status.status === 'delivered' && message.completed_at) {
    const deliveredAt = new Date(message.completed_at)
    if (!Number.isNaN(deliveredAt.getTime())) status.deliveredAt = deliveredAt
  }
  const error = formatTelnyxErrors(message.errors)
  if (error) status.error = error
  return status
}
