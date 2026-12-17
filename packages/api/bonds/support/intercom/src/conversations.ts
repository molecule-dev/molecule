/**
 * Intercom conversation operations: create, get, reply (or note) and close.
 *
 * Every conversation returned is read with `display_as=plaintext`, so message
 * bodies are plain text. After a write succeeds, nothing throws for the
 * follow-up read: a failed read returns what the write itself reported, so a
 * caller never retries (and duplicates) a write that already happened.
 *
 * @module
 */

import type {
  CreateSupportConversationParams,
  ReplyToSupportConversationParams,
  SupportConversation,
  SupportMessage,
} from '@molecule/api-support'

import {
  failure,
  IntercomApiError,
  intercomRequest,
  type IntercomResponse,
  invalidResponse,
  isRecord,
} from './client.js'
import {
  idOf,
  isoOf,
  requireBody,
  requireConversationId,
  requireId,
  toConversation,
} from './mapping.js'

/** Resolves the admin a write acts as when the caller names none. */
export type DefaultAdminResolver = (operation: string) => Promise<string>

/**
 * Builds a conversation path.
 * @param id - The validated conversation id.
 * @param suffix - The sub-resource (e.g. `'/reply'`).
 * @returns The path.
 */
const conversationPath = (id: string, suffix = ''): string =>
  `/conversations/${encodeURIComponent(id)}${suffix}`

/**
 * Reads a conversation with plain-text bodies.
 * @param id - The validated conversation id.
 * @param operation - The provider operation, for errors and telemetry.
 * @returns The conversation, or `null` when Intercom has none with that id.
 * @throws {IntercomApiError} When Intercom could not answer.
 */
const fetchConversation = async (
  id: string,
  operation: string,
): Promise<SupportConversation | null> => {
  const response = await intercomRequest({
    operation,
    method: 'GET',
    path: conversationPath(id),
    query: { display_as: 'plaintext' },
    accept: [404],
  })
  if (response.status === 404) return null
  const conversation = toConversation(response.body, { messages: true })
  if (!conversation) throw invalidResponse(operation, response, 'a conversation')
  return conversation
}

/**
 * Reads a conversation back after a successful write, falling back to what
 * the write reported when the read fails (the failure is still reported to
 * telemetry).
 * @param id - The validated conversation id.
 * @param operation - The provider operation.
 * @param fallback - Builds the result from the write's own response.
 * @returns The conversation.
 */
const readBack = async (
  id: string,
  operation: string,
  fallback: () => SupportConversation,
): Promise<SupportConversation> => {
  try {
    const conversation = await fetchConversation(id, operation)
    if (conversation) return conversation
    failure(
      'IntercomReadBackMissing',
      new IntercomApiError(`Intercom ${operation} could not read conversation ${id} back`, {
        operation,
        status: 404,
      }),
    )
  } catch (error) {
    // An IntercomApiError was already reported by failure(); anything else
    // (a config error, a bug) is not a transient read failure.
    if (!(error instanceof IntercomApiError)) throw error
  }
  return fallback()
}

/**
 * Maps the conversation a reply / close call returns, without messages
 * (its bodies are HTML, not the plain text `messages` promises).
 * @param operation - The provider operation.
 * @param response - The write's response.
 * @returns The conversation.
 * @throws {IntercomApiError} When the body is not a conversation.
 */
const fromWrite = (operation: string, response: IntercomResponse): SupportConversation => {
  const conversation = toConversation(response.body, { messages: false })
  if (!conversation) throw invalidResponse(operation, response, 'a conversation')
  return conversation
}

/**
 * Starts a conversation as a contact (user or lead), then titles it with
 * `subject` when one is given.
 *
 * The title is set by a second call; if that call fails the conversation is
 * still returned (without `subject`) and the failure goes to telemetry —
 * retrying would open a second conversation.
 *
 * @param params - The contact id, the first message and an optional subject.
 * @returns The new conversation with its first message.
 * @throws {TypeError} When a parameter is malformed.
 * @throws {IntercomApiError} When Intercom rejects the conversation (e.g. 404: no such contact).
 */
export const createConversation = async (
  params: CreateSupportConversationParams,
): Promise<SupportConversation> => {
  if (!isRecord(params)) throw new TypeError('createConversation params must be an object')
  const contactId = requireId(params.contactId, 'createConversation contactId')
  const body = requireBody(params.body, 'createConversation body')
  const subject =
    params.subject === undefined
      ? undefined
      : requireBody(params.subject, 'createConversation subject')

  const created = await intercomRequest({
    operation: 'createConversation',
    method: 'POST',
    path: '/conversations',
    body: { from: { type: 'contact', id: contactId }, body },
  })
  const message = isRecord(created.body) ? created.body : {}
  const conversationId = idOf(message.conversation_id)
  if (!conversationId) {
    throw invalidResponse('createConversation', created, 'a message with a conversation_id')
  }

  let titled = false
  if (subject !== undefined) {
    try {
      await intercomRequest({
        operation: 'createConversation',
        method: 'PUT',
        path: conversationPath(conversationId),
        body: { title: subject },
      })
      titled = true
    } catch (error) {
      // Already reported by failure(); the conversation exists, so it is
      // returned without its title rather than thrown (a retry would duplicate it).
      if (!(error instanceof IntercomApiError)) throw error
    }
  }

  return readBack(conversationId, 'createConversation', () => {
    const conversation: SupportConversation = { id: conversationId, status: 'open', contactId }
    if (titled && subject !== undefined) conversation.subject = subject
    const messageId = idOf(message.id)
    const createdAt = isoOf(message.created_at)
    if (messageId) {
      const first: SupportMessage = { id: messageId, authorType: 'user', authorId: contactId, body }
      if (createdAt) first.createdAt = createdAt
      conversation.messages = [first]
    }
    if (createdAt) conversation.createdAt = createdAt
    return conversation
  })
}

/**
 * Reads a conversation and its customer-visible messages (plain text, notes
 * excluded).
 *
 * @param id - The conversation id.
 * @returns The conversation, or `null` when Intercom has none with that id.
 * @throws {TypeError} When `id` is not a conversation id.
 * @throws {IntercomApiError} When Intercom could not answer.
 */
export const getConversation = async (id: string): Promise<SupportConversation | null> =>
  fetchConversation(requireConversationId(id, 'getConversation id'), 'getConversation')

/**
 * Finds the contact a user reply is written as when the caller names none.
 * @param id - The validated conversation id.
 * @returns The conversation's first contact id.
 * @throws {IntercomApiError} When the conversation does not exist or Intercom could not answer.
 * @throws {TypeError} When the conversation has no contact.
 */
const contactOf = async (id: string): Promise<string> => {
  const response = await intercomRequest({
    operation: 'replyToConversation',
    method: 'GET',
    path: conversationPath(id),
  })
  const conversation = toConversation(response.body, { messages: false })
  if (!conversation) throw invalidResponse('replyToConversation', response, 'a conversation')
  if (!conversation.contactId) {
    throw new TypeError(
      `conversation ${id} has no contact to reply as — pass authorId (the contact id)`,
    )
  }
  return conversation.contactId
}

/**
 * Adds a reply to a conversation, or an internal note with `note: true`.
 *
 * An admin reply without `authorId` is written as the default admin; a user
 * reply without `authorId` is written as the conversation's contact.
 *
 * @param id - The conversation id.
 * @param params - The body, the author and whether it is an internal note.
 * @param defaultAdminId - Resolves the default admin.
 * @returns The conversation after the reply.
 * @throws {TypeError} When a parameter is malformed, or a user tries to write a note.
 * @throws {IntercomApiError} When Intercom rejects the reply (e.g. 404: no such conversation).
 */
export const replyToConversation = async (
  id: string,
  params: ReplyToSupportConversationParams,
  defaultAdminId: DefaultAdminResolver,
): Promise<SupportConversation> => {
  const conversationId = requireConversationId(id, 'replyToConversation id')
  if (!isRecord(params)) throw new TypeError('replyToConversation params must be an object')
  const body = requireBody(params.body, 'replyToConversation body')
  if (params.authorType !== 'user' && params.authorType !== 'admin') {
    throw new TypeError("replyToConversation authorType must be 'user' or 'admin'")
  }
  if (params.note !== undefined && typeof params.note !== 'boolean') {
    throw new TypeError('replyToConversation note must be a boolean')
  }
  if (params.note && params.authorType === 'user') {
    throw new TypeError(
      "only admins can write internal notes — use authorType: 'admin' with note: true",
    )
  }
  const authorId =
    params.authorId === undefined
      ? undefined
      : requireId(params.authorId, 'replyToConversation authorId')

  const reply =
    params.authorType === 'admin'
      ? {
          message_type: params.note ? 'note' : 'comment',
          type: 'admin',
          admin_id: authorId ?? (await defaultAdminId('replyToConversation')),
          body,
        }
      : {
          message_type: 'comment',
          type: 'user',
          intercom_user_id: authorId ?? (await contactOf(conversationId)),
          body,
        }
  const response = await intercomRequest({
    operation: 'replyToConversation',
    method: 'POST',
    path: conversationPath(conversationId, '/reply'),
    body: reply,
  })
  return readBack(conversationId, 'replyToConversation', () =>
    fromWrite('replyToConversation', response),
  )
}

/**
 * Closes a conversation as an admin.
 *
 * @param id - The conversation id.
 * @param adminId - The admin closing it; the default admin when omitted.
 * @param defaultAdminId - Resolves the default admin.
 * @returns The conversation after closing it.
 * @throws {TypeError} When `id` or `adminId` is malformed.
 * @throws {IntercomApiError} When Intercom rejects the close (e.g. 404: no such conversation).
 */
export const closeConversation = async (
  id: string,
  adminId: string | undefined,
  defaultAdminId: DefaultAdminResolver,
): Promise<SupportConversation> => {
  const conversationId = requireConversationId(id, 'closeConversation id')
  const admin =
    adminId === undefined
      ? await defaultAdminId('closeConversation')
      : requireId(adminId, 'closeConversation adminId')
  const response = await intercomRequest({
    operation: 'closeConversation',
    method: 'POST',
    path: conversationPath(conversationId, '/parts'),
    body: { message_type: 'close', type: 'admin', admin_id: admin },
  })
  return readBack(conversationId, 'closeConversation', () =>
    fromWrite('closeConversation', response),
  )
}
