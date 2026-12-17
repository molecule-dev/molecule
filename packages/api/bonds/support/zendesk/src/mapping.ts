/**
 * Validation of caller input and mapping of Zendesk records (users, tickets,
 * comments) to the `@molecule/api-support` shapes.
 *
 * @module
 */

import type {
  SupportContact,
  SupportConversation,
  SupportConversationStatus,
  SupportMessage,
} from '@molecule/api-support'

import { isRecord } from './client.js'

/**
 * Checks that a value is a Zendesk id (user, ticket or agent id: a string of
 * digits that fits a JSON number exactly) and returns it. Anything that
 * could change the request path (`/`, `.`, `%`, `?`) is refused.
 * @param value - The caller's value.
 * @param what - The parameter name, for the message (e.g. `'contactId'`).
 * @returns The id.
 * @throws {TypeError} When the value is not a Zendesk id (an email is called out by name).
 */
export const requireId = (value: unknown, what: string): string => {
  if (
    typeof value === 'string' &&
    /^[1-9]\d{0,15}$/.test(value) &&
    Number.isSafeInteger(Number(value))
  ) {
    return value
  }
  if (typeof value === 'string' && value.includes('@')) {
    throw new TypeError(
      `${what} must be a Zendesk id, not an email address — look the contact up with ` +
        'upsertContact({ email }) and pass contact.id',
    )
  }
  if (typeof value === 'number') {
    throw new TypeError(`${what} must be a Zendesk id as a string — pass String(${value})`)
  }
  throw new TypeError(
    `${what} must be a Zendesk id (a string of digits), got ${JSON.stringify(value)}`,
  )
}

/**
 * Converts a validated id to the number Zendesk's JSON bodies expect.
 * @param id - An id returned by `requireId()`.
 * @returns The id as a number (exact: `requireId()` only accepts safe integers).
 */
export const numericId = (id: string): number => Number(id)

/**
 * Checks that a message body is a non-blank string and returns it unchanged.
 * @param value - The caller's value.
 * @param what - The parameter name, for the message.
 * @returns The body.
 * @throws {TypeError} When the body is not a string or is blank.
 */
export const requireBody = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${what} must be a non-empty string`)
  }
  return value
}

/**
 * Reads a non-empty string field.
 * @param record - The Zendesk record.
 * @param key - The field to read.
 * @returns The string, or `undefined` when absent, empty or not a string.
 */
const text = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads an id field Zendesk sends as a number (or, rarely, a string).
 * @param value - The raw value.
 * @returns The id as a string, or `undefined`.
 */
export const idOf = (value: unknown): string | undefined => {
  if (typeof value === 'number' && Number.isInteger(value)) return String(value)
  if (typeof value === 'string' && /^-?\d+$/.test(value)) return value
  return undefined
}

/**
 * Normalizes a Zendesk timestamp (ISO 8601) to `Date#toISOString()` form.
 * @param value - The raw value.
 * @returns The ISO string, or `undefined` when the value is not a parseable time.
 */
export const isoOf = (value: unknown): string | undefined => {
  if (typeof value !== 'string' || value === '') return undefined
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined
}

/**
 * Maps a Zendesk user to a `SupportContact`. End users read back as
 * `role: 'user'` (Zendesk has no leads); agents and admins have no role.
 * @param body - The parsed Zendesk user.
 * @returns The contact, or `undefined` when the body is not a user.
 */
export const toContact = (body: unknown): SupportContact | undefined => {
  if (!isRecord(body)) return undefined
  const id = idOf(body.id)
  if (!id) return undefined
  const contact: SupportContact = { id }
  const externalId = text(body, 'external_id') ?? idOf(body.external_id)
  if (externalId) contact.externalId = externalId
  const email = text(body, 'email')
  if (email) contact.email = email
  const name = text(body, 'name')
  if (name) contact.name = name
  const phone = text(body, 'phone')
  if (phone) contact.phone = phone
  if (body.role === 'end-user') contact.role = 'user'
  if (isRecord(body.user_fields)) contact.customAttributes = { ...body.user_fields }
  return contact
}

/**
 * Maps a Zendesk ticket status to the support status: `new` / `open` are
 * waiting on the team (`'open'`), `pending` (waiting on the requester) and
 * `hold` (waiting on a third party) are parked (`'snoozed'`), and `solved` /
 * `closed` are `'closed'`. An unknown status reads as `'open'`.
 * @param value - Zendesk's `status` (with custom statuses, its category).
 * @returns The status.
 */
export const statusOf = (value: unknown): SupportConversationStatus => {
  if (value === 'pending' || value === 'hold') return 'snoozed'
  if (value === 'solved' || value === 'closed') return 'closed'
  return 'open'
}

/** The Zendesk role of each author a comment page sideloaded, keyed by user id. */
export type AuthorRoles = ReadonlyMap<string, string>

/**
 * Works out who wrote a comment: the Zendesk system user (`-1`) and Answer
 * Bot channels are `'bot'`, end users are `'user'`, agents and admins are
 * `'admin'`. An author the page did not sideload is `'user'` when it is the
 * requester and `'admin'` otherwise.
 * @param comment - The Zendesk comment (or audit `Comment` event).
 * @param roles - The sideloaded authors' roles.
 * @param requesterId - The ticket's requester id.
 * @returns The author type.
 */
const authorTypeOf = (
  comment: Record<string, unknown>,
  roles: AuthorRoles,
  requesterId: string | undefined,
): SupportMessage['authorType'] => {
  const authorId = idOf(comment.author_id)
  const channel = isRecord(comment.via) ? comment.via.channel : undefined
  if (authorId === '-1' || (typeof channel === 'string' && channel.startsWith('answer_bot'))) {
    return 'bot'
  }
  const role = authorId === undefined ? undefined : roles.get(authorId)
  if (role === 'end-user') return 'user'
  if (role === 'agent' || role === 'admin') return 'admin'
  return authorId !== undefined && authorId === requesterId ? 'user' : 'admin'
}

/**
 * Maps one public Zendesk comment to a `SupportMessage`, reading its plain
 * text (`plain_body`, else `body`).
 * @param comment - The Zendesk comment (or audit `Comment` event).
 * @param roles - The sideloaded authors' roles.
 * @param requesterId - The ticket's requester id.
 * @returns The message, or `undefined` for an internal note, a non-`Comment`
 *   type, or a comment without an id or text.
 */
export const toMessage = (
  comment: unknown,
  roles: AuthorRoles,
  requesterId: string | undefined,
): SupportMessage | undefined => {
  if (!isRecord(comment) || comment.public !== true || comment.type !== 'Comment') return undefined
  const id = idOf(comment.id)
  const body = text(comment, 'plain_body') ?? text(comment, 'body')
  if (!id || !body || body.trim() === '') return undefined
  const message: SupportMessage = {
    id,
    authorType: authorTypeOf(comment, roles, requesterId),
    body,
  }
  const authorId = idOf(comment.author_id)
  if (authorId) message.authorId = authorId
  const createdAt = isoOf(comment.created_at)
  if (createdAt) message.createdAt = createdAt
  return message
}

/**
 * Maps a Zendesk ticket to a `SupportConversation` (without messages).
 * @param body - The parsed Zendesk ticket.
 * @returns The conversation, or `undefined` when the body is not a ticket.
 */
export const toConversation = (body: unknown): SupportConversation | undefined => {
  if (!isRecord(body)) return undefined
  const id = idOf(body.id)
  if (!id) return undefined
  const conversation: SupportConversation = { id, status: statusOf(body.status) }
  const subject = text(body, 'subject')
  if (subject) conversation.subject = subject
  const contactId = idOf(body.requester_id)
  if (contactId) conversation.contactId = contactId
  const assigneeId = idOf(body.assignee_id)
  if (assigneeId) conversation.assigneeId = assigneeId
  const createdAt = isoOf(body.created_at)
  if (createdAt) conversation.createdAt = createdAt
  const updatedAt = isoOf(body.updated_at)
  if (updatedAt) conversation.updatedAt = updatedAt
  return conversation
}
