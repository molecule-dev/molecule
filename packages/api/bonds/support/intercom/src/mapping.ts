/**
 * Validation of caller input and mapping of Intercom records to the
 * `@molecule/api-support` shapes.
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
 * The characters an Intercom id may contain. Contact ids are 24-character
 * hex strings, conversation, part and admin ids are digits; anything that
 * could change the request path (`/`, `.`, `%`, `?`) is refused.
 */
const ID_FORMAT = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Checks that a value is a usable Intercom id and returns it.
 * @param value - The caller's value.
 * @param what - The parameter name, for the message (e.g. `'contactId'`).
 * @returns The id.
 * @throws {TypeError} When the value is not an Intercom id (an email is called out by name).
 */
export const requireId = (value: unknown, what: string): string => {
  if (typeof value === 'string' && ID_FORMAT.test(value)) return value
  if (typeof value === 'string' && value.includes('@')) {
    throw new TypeError(
      `${what} must be an Intercom id, not an email address — look the contact up with ` +
        'upsertContact({ email }) and pass contact.id',
    )
  }
  throw new TypeError(
    `${what} must be an Intercom id (letters, digits, "_" or "-"), got ${JSON.stringify(value)}`,
  )
}

/**
 * Checks that a value is an Intercom conversation id (a string of digits)
 * and returns it. Refusing anything else also keeps Intercom's `last` alias
 * (reply to a contact's latest conversation) out of reach.
 * @param value - The caller's value.
 * @param what - The parameter name, for the message.
 * @returns The id.
 * @throws {TypeError} When the value is not a string of digits.
 */
export const requireConversationId = (value: unknown, what: string): string => {
  if (typeof value === 'string' && /^\d{1,32}$/.test(value)) return value
  throw new TypeError(
    `${what} must be an Intercom conversation id (a string of digits), got ${JSON.stringify(value)}`,
  )
}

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
 * @param record - The Intercom record.
 * @param key - The field to read.
 * @returns The string, or `undefined` when absent, empty or not a string.
 */
const text = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Reads an id field Intercom may send as a string or a number.
 * @param value - The raw value.
 * @returns The id as a string, or `undefined`.
 */
export const idOf = (value: unknown): string | undefined => {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/**
 * Converts an Intercom timestamp (Unix seconds) to ISO 8601.
 * @param value - The raw value.
 * @returns The ISO string, or `undefined` when the value is not a positive number.
 */
export const isoOf = (value: unknown): string | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? new Date(value * 1000).toISOString()
    : undefined

/**
 * Maps an Intercom contact to a `SupportContact`.
 * @param body - The parsed Intercom contact.
 * @returns The contact, or `undefined` when the body is not a contact.
 */
export const toContact = (body: unknown): SupportContact | undefined => {
  if (!isRecord(body)) return undefined
  const id = idOf(body.id)
  if (!id) return undefined
  const contact: SupportContact = { id }
  const externalId = text(body, 'external_id')
  if (externalId) contact.externalId = externalId
  const email = text(body, 'email')
  if (email) contact.email = email
  const name = text(body, 'name')
  if (name) contact.name = name
  const phone = text(body, 'phone')
  if (phone) contact.phone = phone
  if (body.role === 'user' || body.role === 'lead') contact.role = body.role
  if (isRecord(body.custom_attributes)) contact.customAttributes = { ...body.custom_attributes }
  return contact
}

/**
 * The conversation part types whose body the contact sees: replies, plus the
 * message an admin may attach to an assignment, open, close or snooze. An
 * allowlist on purpose — notes (`note`, `note_and_reopen`) and any part type
 * Intercom adds later stay out of `messages`.
 */
const VISIBLE_PART_TYPES = new Set(['comment', 'assignment', 'open', 'close', 'snoozed'])

/**
 * Maps an Intercom author type to the support author type.
 * @param value - Intercom's `author.type`.
 * @returns The author type, or `undefined` for one that is not a person or bot.
 */
const authorTypeOf = (value: unknown): SupportMessage['authorType'] | undefined => {
  if (value === 'user' || value === 'lead' || value === 'contact') return 'user'
  if (value === 'admin' || value === 'team') return 'admin'
  if (value === 'bot') return 'bot'
  return undefined
}

/**
 * Maps one Intercom message (the conversation source or a part) to a `SupportMessage`.
 * @param record - The source or part.
 * @param createdAt - The message time (Unix seconds).
 * @returns The message, or `undefined` when it has no id, no body or an unknown author.
 */
const toMessage = (
  record: Record<string, unknown>,
  createdAt: unknown,
): SupportMessage | undefined => {
  const id = idOf(record.id)
  const body = text(record, 'body')
  const author = isRecord(record.author) ? record.author : {}
  const authorType = authorTypeOf(author.type)
  if (!id || !body || body.trim() === '' || !authorType) return undefined
  const message: SupportMessage = { id, authorType, body }
  const authorId = idOf(author.id)
  if (authorId) message.authorId = authorId
  const iso = isoOf(createdAt)
  if (iso) message.createdAt = iso
  return message
}

/**
 * Reads a conversation's customer-visible messages, oldest first: the
 * source (the first message) and every visible part with a body.
 * @param body - The Intercom conversation.
 * @returns The messages.
 */
const messagesOf = (body: Record<string, unknown>): SupportMessage[] => {
  const messages: SupportMessage[] = []
  if (isRecord(body.source)) {
    const first = toMessage(body.source, body.created_at)
    if (first) messages.push(first)
  }
  const list = isRecord(body.conversation_parts) ? body.conversation_parts.conversation_parts : []
  for (const part of Array.isArray(list) ? list : []) {
    if (!isRecord(part) || !VISIBLE_PART_TYPES.has(String(part.part_type))) continue
    const message = toMessage(part, part.created_at)
    if (message) messages.push(message)
  }
  return messages
}

/**
 * Reads a conversation's state, falling back to the `open` flag for a state
 * this bond does not know.
 * @param body - The Intercom conversation.
 * @returns The status.
 */
const statusOf = (body: Record<string, unknown>): SupportConversationStatus => {
  if (body.state === 'open' || body.state === 'closed' || body.state === 'snoozed') {
    return body.state
  }
  return body.open === false ? 'closed' : 'open'
}

/**
 * Maps an Intercom conversation to a `SupportConversation`.
 * @param body - The parsed Intercom conversation.
 * @param options - Mapping options.
 * @param options.messages - Whether to read the messages (only when the body
 *   was fetched with `display_as=plaintext`, so bodies are plain text).
 * @returns The conversation, or `undefined` when the body is not a conversation.
 */
export const toConversation = (
  body: unknown,
  options: { messages: boolean },
): SupportConversation | undefined => {
  if (!isRecord(body)) return undefined
  const id = idOf(body.id)
  if (!id) return undefined
  const conversation: SupportConversation = { id, status: statusOf(body) }
  const source = isRecord(body.source) ? body.source : {}
  const subject = text(body, 'title') ?? text(source, 'subject')
  if (subject) conversation.subject = subject
  const contacts = isRecord(body.contacts) ? body.contacts.contacts : undefined
  const firstContact: unknown = Array.isArray(contacts) ? contacts[0] : undefined
  const contactId = isRecord(firstContact) ? idOf(firstContact.id) : undefined
  if (contactId) conversation.contactId = contactId
  const assigneeId = idOf(body.admin_assignee_id)
  if (assigneeId && assigneeId !== '0') conversation.assigneeId = assigneeId
  if (options.messages) conversation.messages = messagesOf(body)
  const createdAt = isoOf(body.created_at)
  if (createdAt) conversation.createdAt = createdAt
  const updatedAt = isoOf(body.updated_at)
  if (updatedAt) conversation.updatedAt = updatedAt
  return conversation
}
