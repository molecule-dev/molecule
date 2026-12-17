/**
 * Ably outbound webhooks: signature verification and reading the events out
 * of a batched or enveloped request body.
 *
 * @see https://ably.com/docs/platform/integrations/webhooks
 *
 * @module
 */

import { createHmac, timingSafeEqual } from 'node:crypto'

import { decodeAblyData } from './encoding.js'
import { isAblyRecord } from './transport.js'
import type { AblyPresenceAction, AblyWebhookEvent } from './types.js'

/** The header Ably puts a webhook's signature in when the rule signs with an API key. */
export const ABLY_SIGNATURE_HEADER = 'x-ably-signature'

/** Ably's presence actions, in the order of their numeric codes on the wire. */
const PRESENCE_ACTIONS: readonly AblyPresenceAction[] = [
  'absent',
  'present',
  'enter',
  'leave',
  'update',
]

/**
 * Verifies an Ably webhook signature: the base64 HMAC-SHA256 of the raw
 * request body, keyed with the secret part of the API key the rule signs
 * with. FAILS CLOSED: returns `false` for a missing, malformed or wrong
 * signature and never throws. The comparison is constant-time.
 *
 * @param rawBody - The request body EXACTLY as received. Serializing a parsed body again changes the bytes and fails valid requests.
 * @param signature - The `X-Ably-Signature` header value.
 * @param keySecret - The secret part of the Ably API key (after the colon).
 * @returns `true` when the signature matches the body.
 */
export const verifyAblyWebhookSignature = (
  rawBody: string | Uint8Array,
  signature: string,
  keySecret: string,
): boolean => {
  if (!signature || !keySecret) return false
  const expected = createHmac('sha256', keySecret).update(rawBody).digest()
  const given = Buffer.from(signature.trim(), 'base64')
  // The digest length is public, so comparing lengths first leaks nothing.
  return given.length === expected.length && timingSafeEqual(given, expected)
}

/**
 * Reads a presence action, which Ably sends as a number in webhooks and REST
 * responses and as a name in decoded messages.
 * @param action - The `action` field.
 * @returns The action name, or `undefined` when it is not a presence action.
 */
export const toAblyPresenceAction = (action: unknown): AblyPresenceAction | undefined => {
  if (typeof action === 'number') return PRESENCE_ACTIONS[action]
  return PRESENCE_ACTIONS.find((name) => name === action)
}

/**
 * Reads the events of one channel out of its raw message and presence arrays.
 * @param room - The channel name.
 * @param source - The object holding the `messages` and `presence` arrays.
 * @returns The events, in the order Ably listed them.
 */
const channelEvents = (room: string, source: Record<string, unknown>): AblyWebhookEvent[] => {
  const events: AblyWebhookEvent[] = []
  const common = (
    raw: Record<string, unknown>,
  ): {
    room: string
    clientId?: string
    connectionId?: string
    data: unknown
    timestamp?: Date
  } => ({
    room,
    ...(typeof raw.clientId === 'string' && raw.clientId ? { clientId: raw.clientId } : {}),
    ...(typeof raw.connectionId === 'string' ? { connectionId: raw.connectionId } : {}),
    data: decodeAblyData(raw.data, raw.encoding).data,
    ...(typeof raw.timestamp === 'number' ? { timestamp: new Date(raw.timestamp) } : {}),
  })

  for (const raw of Array.isArray(source.messages) ? (source.messages as unknown[]) : []) {
    if (!isAblyRecord(raw)) continue
    events.push({
      kind: 'message',
      ...common(raw),
      ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
      event: typeof raw.name === 'string' ? raw.name : '',
    })
  }
  for (const raw of Array.isArray(source.presence) ? (source.presence as unknown[]) : []) {
    if (!isAblyRecord(raw)) continue
    const action = toAblyPresenceAction(raw.action)
    if (action) events.push({ kind: 'presence', ...common(raw), action })
  }
  return events
}

/**
 * Reads the message and presence events out of a parsed Ably webhook body.
 * Understands both request modes of an ENVELOPED rule: batched
 * (`{ items: [{ data: { channelId, messages | presence } }] }`) and single
 * (`{ channel, messages | presence }`). Channel lifecycle and occupancy events
 * yield nothing. Message data is decoded (see `decodeAblyData`).
 *
 * @param payload - The parsed JSON body of the webhook request.
 * @returns The events in order, or `undefined` when the body is not an enveloped Ably webhook (a rule with enveloping turned off sends only the bare message data).
 */
export const parseAblyWebhook = (payload: unknown): AblyWebhookEvent[] | undefined => {
  if (!isAblyRecord(payload)) return undefined

  if (Array.isArray(payload.items)) {
    const events: AblyWebhookEvent[] = []
    for (const item of payload.items as unknown[]) {
      if (!isAblyRecord(item) || !isAblyRecord(item.data)) continue
      const { channelId } = item.data
      if (typeof channelId === 'string' && channelId) {
        events.push(...channelEvents(channelId, item.data))
      }
    }
    return events
  }

  if (typeof payload.source === 'string' && typeof payload.channel === 'string') {
    return payload.channel ? channelEvents(payload.channel, payload) : []
  }

  return undefined
}
