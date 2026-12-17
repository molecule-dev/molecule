/**
 * Builds Segment HTTP Tracking API messages from the core's analytics shapes
 * and serializes them within Segment's size limits. Internal to the package.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

import {
  SEGMENT_LIBRARY_NAME,
  SEGMENT_MAX_BATCH_BYTES,
  SEGMENT_MAX_MESSAGE_BYTES,
} from './constants.js'
import type {
  SegmentAnalyticsOptions,
  SegmentBatchItem,
  SegmentIdentity,
  SegmentMessage,
  SegmentMessageBase,
} from './types.js'

/** The `anonymousId` a call with neither `userId` nor `anonymousId` is sent under. */
export const ANONYMOUS_ID = 'anonymous'

/** The message-level settings a provider applies to every message. */
export type MessageSettings = Pick<SegmentAnalyticsOptions, 'context' | 'integrations'>

/**
 * Drops `undefined` and empty-string fields so they never overwrite a value or
 * reach Segment as noise.
 * @param fields - The fields to filter.
 * @returns A copy without the empty fields.
 */
const definedOnly = (fields: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined && v !== ''))

/**
 * The identity a message is attributed to. Segment refuses a message with
 * neither id, so that case falls back to the shared `'anonymous'` id.
 * @param userId - The user id, if any.
 * @param anonymousId - The anonymous id, if any.
 * @returns The identity fields to put on the message.
 */
const identityOf = (userId?: string, anonymousId?: string): SegmentIdentity => {
  const identity: SegmentIdentity = {}
  if (userId) identity.userId = userId
  if (anonymousId) identity.anonymousId = anonymousId
  if (!identity.userId && !identity.anonymousId) identity.anonymousId = ANONYMOUS_ID
  return identity
}

/**
 * Formats a call time for Segment.
 * @param at - The call time; now when omitted.
 * @returns The ISO 8601 timestamp.
 * @throws {TypeError} When `at` is an invalid `Date`.
 */
const isoTimestamp = (at?: Date): string => {
  const date = at ?? new Date()
  if (Number.isNaN(date.getTime())) {
    throw new TypeError('Segment: the event timestamp is an invalid Date.')
  }
  return date.toISOString()
}

/**
 * The fields every message carries.
 * @param settings - The provider's context and integrations.
 * @param identity - Who the message is attributed to.
 * @param at - When the call happened; now when omitted.
 * @returns The shared message fields.
 */
const baseFields = (
  settings: MessageSettings,
  identity: SegmentIdentity,
  at?: Date,
): SegmentMessageBase => ({
  ...identity,
  timestamp: isoTimestamp(at),
  messageId: randomUUID(),
  context: { ...settings.context, library: { name: SEGMENT_LIBRARY_NAME } },
  ...(settings.integrations ? { integrations: settings.integrations } : {}),
})

/**
 * Builds the Segment message for one core analytics call.
 *
 * @param item - The call, in the core's own shapes.
 * @param settings - The provider's context and integrations, applied to the message.
 * @returns The Segment message, with a fresh `messageId`.
 * @throws {TypeError} When a track call has no event name, a group call has no group id, or a timestamp is invalid.
 */
export function buildMessage(item: SegmentBatchItem, settings: MessageSettings): SegmentMessage {
  switch (item.type) {
    case 'identify':
      return {
        ...baseFields(settings, identityOf(item.user.userId, item.anonymousId)),
        type: 'identify',
        // Only the named fields are filtered: an unset `email` / `name` must not
        // erase the same key the caller put in `traits`.
        traits: {
          ...item.user.traits,
          ...definedOnly({ email: item.user.email, name: item.user.name }),
        },
      }
    case 'track':
      if (!item.event.name) {
        throw new TypeError('Segment track() needs an event name (AnalyticsEvent.name).')
      }
      return {
        ...baseFields(
          settings,
          identityOf(item.event.userId, item.event.anonymousId),
          item.event.timestamp,
        ),
        type: 'track',
        event: item.event.name,
        properties: { ...item.event.properties },
      }
    case 'page': {
      const { pageView } = item
      return {
        ...baseFields(settings, identityOf(pageView.userId, pageView.anonymousId)),
        type: 'page',
        ...(pageView.name ? { name: pageView.name } : {}),
        ...(pageView.category ? { category: pageView.category } : {}),
        properties: {
          ...pageView.properties,
          ...definedOnly({
            name: pageView.name,
            url: pageView.url,
            path: pageView.path,
            referrer: pageView.referrer,
          }),
        },
      }
    }
    case 'group':
      if (!item.groupId) {
        throw new TypeError('Segment group() needs a group id.')
      }
      return {
        ...baseFields(settings, identityOf(item.identity?.userId, item.identity?.anonymousId)),
        type: 'group',
        groupId: item.groupId,
        traits: { ...item.traits },
      }
  }
}

/**
 * Serializes a value, naming the message when it cannot be serialized.
 * @param value - The value to serialize.
 * @param label - What the value is, for the error message.
 * @returns The JSON text.
 * @throws {TypeError} When the value is not JSON-serializable (a BigInt, a circular reference).
 */
const toJson = (value: unknown, label: string): string => {
  try {
    return JSON.stringify(value)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new TypeError(`Segment ${label} is not JSON-serializable: ${reason}`, { cause: error })
  }
}

/**
 * Refuses a message larger than Segment's per-message limit.
 * @param json - The serialized message.
 * @param message - The message, for the error text.
 * @throws {RangeError} When the message exceeds 32 KB.
 */
const assertMessageSize = (json: string, message: SegmentMessage): void => {
  const bytes = Buffer.byteLength(json)
  if (bytes > SEGMENT_MAX_MESSAGE_BYTES) {
    const what = message.type === 'track' ? `track "${message.event}"` : message.type
    throw new RangeError(
      `Segment ${what} message is ${bytes} bytes; Segment accepts at most ${SEGMENT_MAX_MESSAGE_BYTES}. Send fewer or smaller properties/traits.`,
    )
  }
}

/**
 * Serializes one message as the body of its single-call endpoint
 * (`/identify`, `/track`, `/page`, `/group`).
 *
 * @param message - The message to send.
 * @param sentAt - When the request is sent (lets Segment correct client clock skew).
 * @returns The JSON request body.
 * @throws {RangeError} When the message exceeds Segment's 32 KB limit.
 * @throws {TypeError} When the message is not JSON-serializable.
 */
export function encodeMessage(message: SegmentMessage, sentAt: Date): string {
  const json = toJson({ ...message, sentAt: sentAt.toISOString() }, `${message.type} message`)
  assertMessageSize(json, message)
  return json
}

/**
 * Serializes messages as a `/batch` request body.
 *
 * @param messages - The messages to send together.
 * @param sentAt - When the request is sent (lets Segment correct client clock skew).
 * @returns The JSON request body.
 * @throws {RangeError} When a message exceeds 32 KB or the whole body exceeds 500 KB.
 * @throws {TypeError} When a message is not JSON-serializable.
 */
export function encodeBatch(messages: SegmentMessage[], sentAt: Date): string {
  const parts = messages.map((message) => {
    const json = toJson(message, `${message.type} message`)
    assertMessageSize(json, message)
    return json
  })
  const body = `{"batch":[${parts.join(',')}],"sentAt":${JSON.stringify(sentAt.toISOString())}}`
  const bytes = Buffer.byteLength(body)
  if (bytes > SEGMENT_MAX_BATCH_BYTES) {
    throw new RangeError(
      `Segment batch of ${messages.length} messages is ${bytes} bytes; Segment accepts at most ${SEGMENT_MAX_BATCH_BYTES} per request. Split it into smaller batches.`,
    )
  }
  return body
}
