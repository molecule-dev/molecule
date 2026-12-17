/**
 * Pusher webhook payloads: reading the signature headers and turning the raw
 * JSON body into typed events.
 *
 * @see https://pusher.com/docs/channels/server_api/webhooks/
 *
 * @module
 */

import { parseChannelName } from './channels.js'
import { PusherWebhookError } from './errors.js'
import type { PusherRequestHeaders, PusherWebhook, PusherWebhookEvent } from './types.js'

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads one header by name, whatever the casing of the object's keys.
 *
 * @param headers - The request headers.
 * @param name - The header name, lowercase.
 * @returns The header's (first) value, or `undefined` when it is absent.
 */
export const readHeader = (headers: PusherRequestHeaders, name: string): string | undefined => {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    const first = Array.isArray(value) ? value[0] : value
    if (typeof first === 'string') return first
  }
  return undefined
}

/**
 * Parses a client event's `data`, which Pusher delivers as the string the
 * client sent (JSON, for every Pusher client library).
 *
 * @param data - The webhook event's `data` field.
 * @returns The parsed payload, or the value unchanged when it is not JSON text.
 */
const parseEventData = (data: unknown): unknown => {
  if (typeof data !== 'string') return data
  try {
    return JSON.parse(data)
  } catch (_error) {
    // Intentional: a client may send plain text; the handler gets it as-is.
    return data
  }
}

/**
 * Reads `subscription_count`, which Pusher documents as a count but may send
 * as a number or as digits in a string.
 *
 * @param value - The raw field.
 * @returns The count, or `undefined` when the field is absent or not a count.
 */
const parseCount = (value: unknown): number | undefined => {
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : undefined
}

/**
 * Normalizes one webhook event, reading its channel back into the room or
 * client it addresses.
 *
 * @param raw - One entry of the webhook's `events` array.
 * @returns The typed event, or `undefined` when the entry has no event name.
 */
const toWebhookEvent = (raw: unknown): PusherWebhookEvent | undefined => {
  if (!isRecord(raw) || typeof raw.name !== 'string') return undefined
  const event: PusherWebhookEvent = { name: raw.name }
  if (typeof raw.channel === 'string') {
    event.channel = raw.channel
    const target = parseChannelName(raw.channel)
    if (target?.kind === 'room') event.room = target.room
    if (target?.kind === 'client') event.clientId = target.clientId
  }
  if (typeof raw.socket_id === 'string') event.clientId = raw.socket_id
  if (typeof raw.user_id === 'string') event.userId = raw.user_id
  if (typeof raw.event === 'string') event.event = raw.event
  if ('data' in raw) event.data = parseEventData(raw.data)
  const subscriptionCount = parseCount(raw.subscription_count)
  if (subscriptionCount !== undefined) event.subscriptionCount = subscriptionCount
  return event
}

/**
 * Parses a webhook body that has ALREADY passed signature verification.
 *
 * @param text - The raw request body.
 * @returns The webhook's creation time and its events.
 * @throws {PusherWebhookError} (`statusCode: 400`) when the body is not a Pusher webhook payload.
 */
export const parseWebhookPayload = (text: string): PusherWebhook => {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new PusherWebhookError(400, 'Pusher webhook body is not JSON', { cause: error })
  }
  if (!isRecord(parsed) || typeof parsed.time_ms !== 'number' || !Array.isArray(parsed.events)) {
    throw new PusherWebhookError(400, 'Pusher webhook body has no time_ms / events')
  }
  const events: PusherWebhookEvent[] = []
  for (const raw of parsed.events) {
    const event = toWebhookEvent(raw)
    if (event) events.push(event)
  }
  return { timeMs: parsed.time_ms, events }
}
