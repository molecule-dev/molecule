/**
 * Sentry envelope (v1) serialization.
 *
 * An envelope is newline-separated JSON: an envelope header, then for each
 * item an item header and its payload. `JSON.stringify` never emits a raw
 * newline, so no item needs an explicit `length`.
 *
 * @see https://develop.sentry.dev/sdk/data-model/envelopes/
 *
 * @module
 */

import type { SentryEvent } from './types.js'

/**
 * Serializes one event as an envelope with a single `event` item.
 *
 * @param event - The scrubbed event.
 * @param sentAt - When the envelope is sent (Sentry uses it to correct client clock skew).
 * @returns The envelope body.
 */
export const serializeEnvelope = (event: SentryEvent, sentAt: Date = new Date()): string => {
  const header = { event_id: event.event_id, sent_at: sentAt.toISOString(), sdk: event.sdk }
  return [JSON.stringify(header), JSON.stringify({ type: 'event' }), JSON.stringify(event)].join(
    '\n',
  )
}
