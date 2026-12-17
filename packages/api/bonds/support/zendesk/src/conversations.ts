/**
 * Zendesk conversation operations (Zendesk tickets): create, get, reply (or
 * note) and close.
 *
 * Every conversation returned with `messages` is read back from the ticket
 * and its comments. After a write succeeds, nothing throws for the follow-up
 * read: a failed read returns what the write itself reported, so a caller
 * never retries (and duplicates) a write that already happened.
 *
 * @module
 */

import type {
  CreateSupportConversationParams,
  ReplyToSupportConversationParams,
  SupportConversation,
  SupportMessage,
} from '@molecule/api-support'

import type { DefaultAgentResolver } from './agent.js'
import {
  failure,
  invalidResponse,
  isRecord,
  ZendeskApiError,
  zendeskRequest,
  type ZendeskResponse,
} from './client.js'
import { idOf, numericId, requireBody, requireId, toConversation, toMessage } from './mapping.js'

/** Comments read per page (Zendesk's maximum). */
const COMMENT_PAGE_SIZE = 100

/** Pages of comments read per conversation: the 500 most recent comments. */
export const ZENDESK_COMMENT_PAGE_LIMIT = 5

/**
 * Builds a ticket path.
 * @param id - The validated ticket id.
 * @param suffix - The sub-resource (e.g. `'/comments'`).
 * @returns The path.
 */
const ticketPath = (id: string, suffix = ''): string =>
  `/tickets/${encodeURIComponent(id)}${suffix}.json`

/**
 * Maps a `{ ticket }` response, throwing when the body is not a ticket.
 * @param operation - The provider operation.
 * @param response - The response.
 * @returns The conversation (without messages).
 * @throws {ZendeskApiError} When the body is not a ticket.
 */
const ticketFrom = (operation: string, response: ZendeskResponse): SupportConversation => {
  const conversation = toConversation(isRecord(response.body) ? response.body.ticket : undefined)
  if (!conversation) throw invalidResponse(operation, response, 'a ticket')
  return conversation
}

/**
 * Reads a ticket.
 * @param id - The validated ticket id.
 * @param operation - The provider operation.
 * @returns The conversation (without messages), or `null` when Zendesk has no such ticket.
 * @throws {ZendeskApiError} When Zendesk could not answer.
 */
const fetchTicket = async (id: string, operation: string): Promise<SupportConversation | null> => {
  const response = await zendeskRequest({
    operation,
    method: 'GET',
    path: ticketPath(id),
    accept: [404],
  })
  return response.status === 404 ? null : ticketFrom(operation, response)
}

/**
 * Reads a ticket that must exist (a write is about to change it).
 * @param id - The validated ticket id.
 * @param operation - The provider operation.
 * @returns The conversation (without messages).
 * @throws {ZendeskApiError} When the ticket does not exist (status 404) or Zendesk could not answer.
 */
const requireTicket = async (id: string, operation: string): Promise<SupportConversation> =>
  ticketFrom(operation, await zendeskRequest({ operation, method: 'GET', path: ticketPath(id) }))

/**
 * Reads the customer-visible messages of a ticket: the most recent comments
 * (newest first, at most `ZENDESK_COMMENT_PAGE_LIMIT` pages), with their
 * authors sideloaded, returned oldest first without internal notes.
 * @param id - The validated ticket id.
 * @param requesterId - The ticket's requester id.
 * @param operation - The provider operation.
 * @returns The messages, or `null` when the ticket disappeared between calls.
 * @throws {ZendeskApiError} When Zendesk could not answer.
 */
const fetchMessages = async (
  id: string,
  requesterId: string | undefined,
  operation: string,
): Promise<SupportMessage[] | null> => {
  const comments: unknown[] = []
  const roles = new Map<string, string>()
  let after: string | undefined
  for (let page = 0; page < ZENDESK_COMMENT_PAGE_LIMIT; page++) {
    const response = await zendeskRequest({
      operation,
      method: 'GET',
      path: ticketPath(id, '/comments'),
      query: {
        'page[size]': String(COMMENT_PAGE_SIZE),
        'page[after]': after,
        sort: '-created_at',
        include: 'users',
      },
      accept: [404],
    })
    if (response.status === 404) return null
    const body = isRecord(response.body) ? response.body : {}
    if (!Array.isArray(body.comments)) throw invalidResponse(operation, response, 'a comment list')
    comments.push(...body.comments)
    for (const user of Array.isArray(body.users) ? body.users : []) {
      const userId = isRecord(user) ? idOf(user.id) : undefined
      if (userId && isRecord(user) && typeof user.role === 'string') roles.set(userId, user.role)
    }
    const meta = isRecord(body.meta) ? body.meta : {}
    after = typeof meta.after_cursor === 'string' ? meta.after_cursor : undefined
    if (meta.has_more !== true || !after) break
  }
  return comments
    .reverse()
    .map((comment) => toMessage(comment, roles, requesterId))
    .filter((message): message is SupportMessage => message !== undefined)
}

/**
 * Reads a ticket and its customer-visible messages.
 * @param id - The validated ticket id.
 * @param operation - The provider operation, for errors and telemetry.
 * @returns The conversation, or `null` when Zendesk has no such ticket.
 * @throws {ZendeskApiError} When Zendesk could not answer.
 */
const fetchConversation = async (
  id: string,
  operation: string,
): Promise<SupportConversation | null> => {
  const conversation = await fetchTicket(id, operation)
  if (!conversation) return null
  const messages = await fetchMessages(id, conversation.contactId, operation)
  if (!messages) return null
  return { ...conversation, messages }
}

/**
 * Reads a conversation back after a successful write, falling back to what
 * the write reported when the read fails (the failure is still reported to
 * telemetry).
 * @param id - The validated ticket id.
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
      'ZendeskReadBackMissing',
      new ZendeskApiError(`Zendesk ${operation} could not read ticket ${id} back`, {
        operation,
        status: 404,
      }),
    )
  } catch (error) {
    // A ZendeskApiError was already reported by failure(); anything else
    // (a config error, a bug) is not a transient read failure.
    if (!(error instanceof ZendeskApiError)) throw error
  }
  return fallback()
}

/**
 * Reads the first comment of a ticket-create response from its audit, for
 * the fallback result when the read-back fails.
 * @param body - The create response body.
 * @param contactId - The requester (the comment's author).
 * @returns The first message, when the audit carries it.
 */
const firstMessageOf = (body: unknown, contactId: string): SupportMessage | undefined => {
  const audit = isRecord(body) ? body.audit : undefined
  const events = isRecord(audit) && Array.isArray(audit.events) ? audit.events : []
  const comment: unknown = events.find((event) => isRecord(event) && event.type === 'Comment')
  if (!isRecord(comment)) return undefined
  const createdAt = isRecord(audit) ? audit.created_at : undefined
  return toMessage({ created_at: createdAt, ...comment }, new Map(), contactId)
}

/**
 * Opens a ticket as a contact: the contact is the requester and the
 * submitter, so the first (public) comment is written as them.
 *
 * @param params - The contact id, the first message and an optional subject.
 * @returns The new conversation with its first message.
 * @throws {TypeError} When a parameter is malformed.
 * @throws {ZendeskApiError} When Zendesk rejects the ticket (e.g. 422: no such user).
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

  const created = await zendeskRequest({
    operation: 'createConversation',
    method: 'POST',
    path: '/tickets.json',
    body: {
      ticket: {
        requester_id: numericId(contactId),
        submitter_id: numericId(contactId),
        ...(subject === undefined ? {} : { subject }),
        comment: { body, public: true },
      },
    },
  })
  const ticket = ticketFrom('createConversation', created)

  return readBack(ticket.id, 'createConversation', () => {
    const conversation: SupportConversation = { contactId, ...ticket }
    const first = firstMessageOf(created.body, contactId)
    if (first) conversation.messages = [first]
    return conversation
  })
}

/**
 * Reads a conversation and its customer-visible messages (plain text,
 * internal notes excluded).
 *
 * @param id - The ticket id.
 * @returns The conversation, or `null` when Zendesk has no ticket with that id.
 * @throws {TypeError} When `id` is not a Zendesk id.
 * @throws {ZendeskApiError} When Zendesk could not answer.
 */
export const getConversation = async (id: string): Promise<SupportConversation | null> =>
  fetchConversation(requireId(id, 'getConversation id'), 'getConversation')

/**
 * Adds a public reply to a ticket, or an internal note with `note: true`
 * (`PUT /tickets/{id}.json` with `comment: { body, public, author_id }`).
 *
 * An admin reply without `authorId` is written as the configured `adminId`,
 * else as the user the credentials belong to; a user reply without
 * `authorId` is written as the ticket's requester.
 *
 * @param id - The ticket id.
 * @param params - The body, the author and whether it is an internal note.
 * @param configuredAgentId - The provider's `adminId` option, if any.
 * @returns The conversation after the reply.
 * @throws {TypeError} When a parameter is malformed, or a user tries to write a note.
 * @throws {ZendeskApiError} When Zendesk rejects the reply (e.g. 404: no such ticket).
 */
export const replyToConversation = async (
  id: string,
  params: ReplyToSupportConversationParams,
  configuredAgentId: string | undefined,
): Promise<SupportConversation> => {
  const ticketId = requireId(id, 'replyToConversation id')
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
  const named =
    params.authorId === undefined
      ? undefined
      : requireId(params.authorId, 'replyToConversation authorId')

  let authorId: string | undefined
  if (params.authorType === 'admin') {
    authorId = named ?? configuredAgentId
  } else {
    authorId = named
    if (authorId === undefined) {
      const ticket = await requireTicket(ticketId, 'replyToConversation')
      authorId = ticket.contactId
      if (authorId === undefined) {
        throw new TypeError(
          `ticket ${ticketId} has no requester to reply as — pass authorId (the contact id)`,
        )
      }
    }
  }

  const response = await zendeskRequest({
    operation: 'replyToConversation',
    method: 'PUT',
    path: ticketPath(ticketId),
    body: {
      ticket: {
        comment: {
          body,
          public: !params.note,
          ...(authorId === undefined ? {} : { author_id: numericId(authorId) }),
        },
      },
    },
  })
  return readBack(ticketId, 'replyToConversation', () =>
    ticketFrom('replyToConversation', response),
  )
}

/**
 * Closes a ticket by setting its status to `'solved'`.
 *
 * Zendesk only solves an assigned ticket, so an unassigned one is assigned
 * to `adminId` (else the default agent) in the same update; an assigned
 * ticket keeps its assignee. A ticket that is already solved or closed is
 * returned unchanged.
 *
 * @param id - The ticket id.
 * @param adminId - The agent to assign an unassigned ticket to; the default agent when omitted.
 * @param defaultAgentId - Resolves the default agent.
 * @returns The conversation after closing it.
 * @throws {TypeError} When `id` or `adminId` is malformed.
 * @throws {ZendeskApiError} When Zendesk rejects the close (e.g. 404: no such ticket).
 */
export const closeConversation = async (
  id: string,
  adminId: string | undefined,
  defaultAgentId: DefaultAgentResolver,
): Promise<SupportConversation> => {
  const ticketId = requireId(id, 'closeConversation id')
  const named = adminId === undefined ? undefined : requireId(adminId, 'closeConversation adminId')
  const current = await requireTicket(ticketId, 'closeConversation')
  if (current.status === 'closed') return readBack(ticketId, 'closeConversation', () => current)

  const assignee =
    current.assigneeId === undefined
      ? (named ?? (await defaultAgentId('closeConversation')))
      : undefined
  const response = await zendeskRequest({
    operation: 'closeConversation',
    method: 'PUT',
    path: ticketPath(ticketId),
    body: {
      ticket: {
        status: 'solved',
        ...(assignee === undefined ? {} : { assignee_id: numericId(assignee) }),
      },
    },
  })
  return readBack(
    ticketId,
    'closeConversation',
    () =>
      toConversation(isRecord(response.body) ? response.body.ticket : undefined) ?? {
        ...current,
        status: 'closed',
        ...(assignee === undefined ? {} : { assigneeId: assignee }),
      },
  )
}
