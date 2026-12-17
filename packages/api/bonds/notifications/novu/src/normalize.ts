/**
 * Normalizers from Novu's wire shapes to this bond's types. Internal: not
 * re-exported from the package barrel.
 *
 * @module
 */

import type {
  NovuInAppNotification,
  NovuPage,
  NovuRecipient,
  NovuSubscriber,
  NovuTriggerResult,
} from './types.js'

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads the `data` field Novu wraps every response in.
 * @param body - The parsed response body.
 * @returns The `data` value, or `undefined` when the body has none.
 */
export const dataOf = (body: unknown): unknown => (isRecord(body) ? body.data : undefined)

/**
 * Keeps a value only when it is a string (Novu sends `null` for unset fields).
 * @param value - Any parsed JSON value.
 * @returns The string, or `undefined`.
 */
const optionalString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

/**
 * Reads Novu's `_id` (or `id`) field.
 * @param raw - A parsed JSON object.
 * @returns The ID, or `undefined` when absent or empty.
 */
const idOf = (raw: Record<string, unknown>): string | undefined =>
  optionalString(raw._id) || optionalString(raw.id) || undefined

/**
 * Whether a value is a usable trigger recipient: a non-empty subscriber ID,
 * an object with a non-empty `subscriberId`, or a topic.
 * @param value - The value to check.
 * @returns `true` for a recipient.
 */
export const isRecipient = (value: unknown): value is NovuRecipient => {
  if (typeof value === 'string') return value.trim() !== ''
  if (!isRecord(value)) return false
  if (value.type === 'Topic') return typeof value.topicKey === 'string' && value.topicKey !== ''
  return typeof value.subscriberId === 'string' && value.subscriberId.trim() !== ''
}

/**
 * Whether a value is one recipient or a non-empty list of recipients.
 * @param value - The value to check.
 * @returns `true` when Novu can address it.
 */
export const isRecipients = (value: unknown): value is NovuRecipient | NovuRecipient[] =>
  Array.isArray(value) ? value.length > 0 && value.every(isRecipient) : isRecipient(value)

/**
 * Normalizes one trigger result. A missing status becomes `'unknown'`, which
 * is treated as not processed — the bond never reports a delivery Novu did
 * not confirm.
 * @param raw - The `data` of a trigger response (or one entry of a bulk response).
 * @returns The normalized result.
 */
export const toTriggerResult = (raw: unknown): NovuTriggerResult => {
  const record = isRecord(raw) ? raw : {}
  const { error } = record
  return {
    acknowledged: record.acknowledged === true,
    status: optionalString(record.status) ?? 'unknown',
    transactionId: optionalString(record.transactionId),
    errors: Array.isArray(error)
      ? error.filter((entry): entry is string => typeof entry === 'string')
      : typeof error === 'string'
        ? [error]
        : [],
  }
}

/**
 * Normalizes a Novu subscriber.
 * @param raw - A subscriber object from a response.
 * @returns The subscriber, or `null` when it lacks an ID or `subscriberId`.
 */
export const toSubscriber = (raw: unknown): NovuSubscriber | null => {
  if (!isRecord(raw)) return null
  const id = idOf(raw)
  const subscriberId = optionalString(raw.subscriberId)
  if (!id || !subscriberId) return null
  return {
    id,
    subscriberId,
    email: optionalString(raw.email),
    firstName: optionalString(raw.firstName),
    lastName: optionalString(raw.lastName),
    phone: optionalString(raw.phone),
    avatar: optionalString(raw.avatar),
    locale: optionalString(raw.locale),
    data: isRecord(raw.data) ? raw.data : undefined,
    createdAt: optionalString(raw.createdAt),
    updatedAt: optionalString(raw.updatedAt),
  }
}

/**
 * Normalizes one in-app feed message.
 * @param raw - A message object from a response.
 * @returns The notification, or `null` when it lacks an ID.
 */
export const toNotification = (raw: unknown): NovuInAppNotification | null => {
  if (!isRecord(raw)) return null
  const id = idOf(raw)
  if (!id) return null
  return {
    id,
    content: optionalString(raw.content) ?? '',
    read: raw.read === true,
    seen: raw.seen === true,
    createdAt: optionalString(raw.createdAt),
    transactionId: optionalString(raw.transactionId),
    workflowId: optionalString(raw.templateIdentifier),
    payload: isRecord(raw.payload) ? raw.payload : {},
  }
}

/**
 * Normalizes a list of items, refusing the whole list when any item is malformed.
 * @param raw - The list from a response.
 * @param map - Normalizer for one item (returns `null` when malformed).
 * @returns The items, or `null` when `raw` is not an array or an item is malformed.
 */
export const toList = <T>(raw: unknown, map: (item: unknown) => T | null): T[] | null => {
  if (!Array.isArray(raw)) return null
  const items: T[] = []
  for (const entry of raw) {
    const item = map(entry)
    if (item === null) return null
    items.push(item)
  }
  return items
}

/**
 * Normalizes a paginated Novu response (`{ data, page, pageSize, totalCount, hasMore }`).
 * @param body - The parsed response body.
 * @param map - Normalizer for one item (returns `null` when malformed).
 * @returns The page, or `null` when the body has no well-formed `data` list.
 */
export const toPage = <T>(body: unknown, map: (item: unknown) => T | null): NovuPage<T> | null => {
  if (!isRecord(body)) return null
  const data = toList(body.data, map)
  if (data === null) return null
  return {
    data,
    page: typeof body.page === 'number' ? body.page : 0,
    pageSize: typeof body.pageSize === 'number' ? body.pageSize : data.length,
    totalCount: typeof body.totalCount === 'number' ? body.totalCount : undefined,
    hasMore: body.hasMore === true,
  }
}
