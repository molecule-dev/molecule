/**
 * Tests for createConversation / getConversation / replyToConversation / closeConversation
 * against the Zendesk tickets API.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, provider, ZENDESK_COMMENT_PAGE_LIMIT, ZendeskApiError } from '../index.js'
import {
  AGENT_ID,
  agentUser,
  callAt,
  callLines,
  commentsPage,
  CONTACT_ID,
  CREATED_AT,
  CREATED_ISO,
  CREDENTIAL_AGENT_ID,
  errorResponse,
  jsonResponse,
  mockFetch,
  notFound,
  rejectionOf,
  requesterUser,
  respondWith,
  TICKET_ID,
  UPDATED_ISO,
  useZendeskTestEnv,
  zendeskComment,
  zendeskTicket,
  zendeskUser,
} from './helpers.js'

const TICKET_PATH = `/api/v2/tickets/${TICKET_ID}.json`
const COMMENTS_PATH = `/api/v2/tickets/${TICKET_ID}/comments.json`

/**
 * A `{ ticket }` response.
 * @param overrides - Ticket fields to replace or add.
 * @param status - HTTP status.
 * @returns The response.
 */
const ticketResponse = (overrides: Record<string, unknown> = {}, status = 200): Response =>
  jsonResponse(status, { ticket: zendeskTicket(overrides) })

/** The first comment of the fixture ticket, by the contact. */
const firstComment = (): Record<string, unknown> =>
  zendeskComment(1001, Number(CONTACT_ID), 'Why was I charged twice?')

/** The read-back of the fixture ticket with only its first comment. */
const readBackResponses = (overrides: Record<string, unknown> = {}): Response[] => [
  ticketResponse(overrides),
  commentsPage([firstComment()], [requesterUser()]),
]

/** The message the first comment maps to. */
const firstMessage = {
  id: '1001',
  authorType: 'user',
  authorId: CONTACT_ID,
  body: 'Why was I charged twice?',
  createdAt: CREATED_ISO,
}

describe('createConversation', () => {
  useZendeskTestEnv()

  it('opens a ticket as the contact and reads it back with its first message', async () => {
    respondWith(ticketResponse({}, 201), ...readBackResponses())

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      subject: 'Billing question',
      body: 'Why was I charged twice?',
    })

    expect(callLines()).toEqual([
      'POST /api/v2/tickets.json',
      `GET ${TICKET_PATH}`,
      `GET ${COMMENTS_PATH}`,
    ])
    expect(callAt(0).body).toEqual({
      ticket: {
        requester_id: Number(CONTACT_ID),
        submitter_id: Number(CONTACT_ID),
        subject: 'Billing question',
        comment: { body: 'Why was I charged twice?', public: true },
      },
    })
    expect(callAt(2).query).toEqual({ 'page[size]': '100', sort: '-created_at', include: 'users' })
    expect(conversation).toEqual({
      id: TICKET_ID,
      status: 'open',
      subject: 'Billing question',
      contactId: CONTACT_ID,
      createdAt: CREATED_ISO,
      updatedAt: UPDATED_ISO,
      messages: [firstMessage],
    })
  })

  it('leaves the subject out when none is given', async () => {
    respondWith(ticketResponse({ subject: null }, 201), ...readBackResponses({ subject: null }))

    const conversation = await provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' })

    expect(callAt(0).body).toEqual({
      ticket: {
        requester_id: Number(CONTACT_ID),
        submitter_id: Number(CONTACT_ID),
        comment: { body: 'Hi', public: true },
      },
    })
    expect(conversation.subject).toBeUndefined()
  })

  it('returns what the create reported (first message from its audit) when the read-back fails', async () => {
    respondWith(
      jsonResponse(201, {
        ticket: zendeskTicket(),
        audit: {
          id: 2001,
          created_at: CREATED_AT,
          events: [
            { id: 3001, type: 'Create', field_name: 'status', value: 'new' },
            {
              id: 1001,
              type: 'Comment',
              author_id: Number(CONTACT_ID),
              body: 'Why was I charged twice?',
              plain_body: 'Why was I charged twice?',
              public: true,
            },
          ],
        },
      }),
      errorResponse(503, 'ServiceUnavailable', 'Try again later'),
    )

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      body: 'Why was I charged twice?',
    })

    expect(conversation).toMatchObject({ id: TICKET_ID, status: 'open', contactId: CONTACT_ID })
    expect(conversation.messages).toEqual([firstMessage])
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'createConversation',
        error: { name: 'ZendeskHttp503' },
      }),
    )
  })

  it('reports a ticket that cannot be read back right after it was created, and still returns it', async () => {
    respondWith(ticketResponse({}, 201), notFound())

    const conversation = await provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' })

    expect(conversation).toMatchObject({ id: TICKET_ID, contactId: CONTACT_ID })
    expect(conversation.messages).toBeUndefined()
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'support-zendesk',
      operation: 'createConversation',
      error: { name: 'ZendeskReadBackMissing' },
    })
  })

  it('rethrows a non-Zendesk error from the read-back (a config error is not transient)', async () => {
    mockFetch.mockImplementationOnce(async () => {
      delete process.env.ZENDESK_API_TOKEN
      return ticketResponse({}, 201)
    })

    await expect(
      provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' }),
    ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
  })

  it('throws when Zendesk rejects the ticket (e.g. an unknown requester)', async () => {
    respondWith(
      errorResponse(422, 'RecordInvalid', 'Record validation errors', {
        requester: [{ description: 'Requester: is invalid', error: 'InvalidValue' }],
      }),
    )

    await expect(
      provider.createConversation({ contactId: '999999', body: 'Hi' }),
    ).rejects.toMatchObject({ status: 422, operation: 'createConversation' })
  })

  it('throws when the create response is not a ticket', async () => {
    respondWith(jsonResponse(201, { audit: {} }))

    await expect(
      provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' }),
    ).rejects.toThrow('Zendesk createConversation returned a body that is not a ticket')
  })

  it.each([
    ['an email contactId', { contactId: 'ada@example.com', body: 'Hi' }, /not an email address/],
    ['a blank body', { contactId: CONTACT_ID, body: '  ' }, /body must be a non-empty string/],
    [
      'a blank subject',
      { contactId: CONTACT_ID, body: 'Hi', subject: '' },
      /subject must be a non-empty string/,
    ],
    ['non-object params', 'Hi', /params must be an object/],
  ])('throws a TypeError for %s before any request', async (_label, params, message) => {
    const error = await rejectionOf(() =>
      provider.createConversation(
        params as unknown as Parameters<typeof provider.createConversation>[0],
      ),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('getConversation', () => {
  useZendeskTestEnv()

  it('maps the ticket and its public comments, oldest first, with author types', async () => {
    respondWith(
      ticketResponse({ status: 'open', assignee_id: Number(AGENT_ID) }),
      commentsPage(
        [
          zendeskComment(1009, 77, 'Answer Bot suggestion', {
            via: { channel: 'answer_bot_for_web_widget' },
          }),
          zendeskComment(1008, -1, 'Your request was received'),
          zendeskComment(1007, 555, 'A colleague of Ada'),
          zendeskComment(1006, Number(CONTACT_ID), 'Caller transcript', { type: 'VoiceComment' }),
          zendeskComment(1005, Number(AGENT_ID), '   '),
          zendeskComment(1004, Number(AGENT_ID), 'Duplicate charge from the retry bug', {
            public: false,
          }),
          zendeskComment(1003, Number(AGENT_ID), 'Refunded — sorry!', {
            body: '**Refunded** — sorry!',
            plain_body: 'Refunded — sorry!',
          }),
          zendeskComment(1002, Number(CONTACT_ID), 'Invoice INV-0042', { plain_body: '' }),
          firstComment(),
        ],
        [requesterUser(), agentUser()],
      ),
    )

    const conversation = await provider.getConversation(TICKET_ID)

    expect(callLines()).toEqual([`GET ${TICKET_PATH}`, `GET ${COMMENTS_PATH}`])
    expect(conversation).toEqual({
      id: TICKET_ID,
      status: 'open',
      subject: 'Billing question',
      contactId: CONTACT_ID,
      assigneeId: AGENT_ID,
      createdAt: CREATED_ISO,
      updatedAt: UPDATED_ISO,
      messages: [
        firstMessage,
        { ...firstMessage, id: '1002', body: 'Invoice INV-0042' },
        {
          id: '1003',
          authorType: 'admin',
          authorId: AGENT_ID,
          body: 'Refunded — sorry!',
          createdAt: CREATED_ISO,
        },
        {
          id: '1007',
          authorType: 'admin',
          authorId: '555',
          body: 'A colleague of Ada',
          createdAt: CREATED_ISO,
        },
        {
          id: '1008',
          authorType: 'bot',
          authorId: '-1',
          body: 'Your request was received',
          createdAt: CREATED_ISO,
        },
        {
          id: '1009',
          authorType: 'bot',
          authorId: '77',
          body: 'Answer Bot suggestion',
          createdAt: CREATED_ISO,
        },
      ],
    })
  })

  it('treats an author the page did not sideload as the contact only when it is the requester', async () => {
    respondWith(
      ticketResponse(),
      commentsPage([zendeskComment(1002, 555, 'Agent reply'), firstComment()]),
    )

    const conversation = await provider.getConversation(TICKET_ID)

    expect(conversation?.messages?.map((message) => message.authorType)).toEqual(['user', 'admin'])
  })

  it.each([
    ['new', 'open'],
    ['open', 'open'],
    ['pending', 'snoozed'],
    ['hold', 'snoozed'],
    ['solved', 'closed'],
    ['closed', 'closed'],
    ['something-new', 'open'],
  ])('maps Zendesk status %s to %s', async (zendeskStatus, status) => {
    respondWith(ticketResponse({ status: zendeskStatus }), commentsPage([]))

    await expect(provider.getConversation(TICKET_ID)).resolves.toMatchObject({ status })
  })

  it('follows the comment cursor until has_more is false', async () => {
    respondWith(
      ticketResponse(),
      commentsPage(
        [zendeskComment(1003, Number(CONTACT_ID), 'third')],
        [requesterUser()],
        'cursor-1',
      ),
      commentsPage([zendeskComment(1002, Number(CONTACT_ID), 'second')], [], 'cursor-2'),
      commentsPage([firstComment()], [requesterUser()]),
    )

    const conversation = await provider.getConversation(TICKET_ID)

    expect(callLines()).toHaveLength(4)
    expect(callAt(1).query['page[after]']).toBeUndefined()
    expect(callAt(2).query['page[after]']).toBe('cursor-1')
    expect(callAt(3).query['page[after]']).toBe('cursor-2')
    expect(conversation?.messages?.map((message) => message.body)).toEqual([
      'Why was I charged twice?',
      'second',
      'third',
    ])
    expect(conversation?.messages?.every((message) => message.authorType === 'user')).toBe(true)
  })

  it(`reads at most ${ZENDESK_COMMENT_PAGE_LIMIT} pages, keeping the most recent comments`, async () => {
    respondWith(ticketResponse())
    for (let page = 0; page < ZENDESK_COMMENT_PAGE_LIMIT + 2; page++) {
      respondWith(
        commentsPage(
          [zendeskComment(2000 - page, Number(CONTACT_ID), `page ${page}`)],
          [],
          `c${page}`,
        ),
      )
    }

    const conversation = await provider.getConversation(TICKET_ID)

    expect(mockFetch).toHaveBeenCalledTimes(1 + ZENDESK_COMMENT_PAGE_LIMIT)
    expect(conversation?.messages).toHaveLength(ZENDESK_COMMENT_PAGE_LIMIT)
    expect(conversation?.messages?.at(-1)?.body).toBe('page 0')
    expect(conversation?.messages?.[0]?.body).toBe(`page ${ZENDESK_COMMENT_PAGE_LIMIT - 1}`)
  })

  it('resolves null for an unknown ticket without reading comments', async () => {
    respondWith(notFound())

    await expect(provider.getConversation('999999')).resolves.toBeNull()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('resolves null when the ticket disappears before its comments are read', async () => {
    respondWith(ticketResponse(), notFound())

    await expect(provider.getConversation(TICKET_ID)).resolves.toBeNull()
  })

  it('throws when the comments body is not a comment list', async () => {
    respondWith(ticketResponse(), jsonResponse(200, { comments: null }))

    await expect(provider.getConversation(TICKET_ID)).rejects.toThrow(
      'Zendesk getConversation returned a body that is not a comment list',
    )
  })

  it('throws when Zendesk could not answer', async () => {
    respondWith(errorResponse(500, 'InternalError', 'Something went wrong'))

    await expect(provider.getConversation(TICKET_ID)).rejects.toBeInstanceOf(ZendeskApiError)
  })

  it.each([
    ['an email', 'ada@example.com'],
    ['a path', `${TICKET_ID}/comments`],
    ['an empty string', ''],
  ])('throws a TypeError for %s before any request', async (_label, id) => {
    await expect(provider.getConversation(id)).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('replyToConversation', () => {
  useZendeskTestEnv()

  it('adds a public admin reply as the credentials user (no author_id) and reads the ticket back', async () => {
    respondWith(ticketResponse({ status: 'open' }), ...readBackResponses({ status: 'open' }))

    const conversation = await provider.replyToConversation(TICKET_ID, {
      authorType: 'admin',
      body: 'Refunded — sorry!',
    })

    expect(callLines()).toEqual([
      `PUT ${TICKET_PATH}`,
      `GET ${TICKET_PATH}`,
      `GET ${COMMENTS_PATH}`,
    ])
    expect(callAt(0).body).toEqual({
      ticket: { comment: { body: 'Refunded — sorry!', public: true } },
    })
    expect(conversation).toMatchObject({ id: TICKET_ID, status: 'open', messages: [firstMessage] })
  })

  it('adds an internal note as a private comment', async () => {
    respondWith(ticketResponse(), ...readBackResponses())

    await provider.replyToConversation(TICKET_ID, {
      authorType: 'admin',
      authorId: AGENT_ID,
      body: 'Duplicate charge from the retry bug',
      note: true,
    })

    expect(callAt(0).body).toEqual({
      ticket: {
        comment: {
          body: 'Duplicate charge from the retry bug',
          public: false,
          author_id: Number(AGENT_ID),
        },
      },
    })
  })

  it('writes admin replies as createProvider({ adminId }) when the call names no author', async () => {
    respondWith(ticketResponse(), ...readBackResponses())

    await createProvider({ adminId: AGENT_ID }).replyToConversation(TICKET_ID, {
      authorType: 'admin',
      body: 'On it',
    })

    expect(callAt(0).body).toEqual({
      ticket: { comment: { body: 'On it', public: true, author_id: Number(AGENT_ID) } },
    })
  })

  it("writes a user reply without authorId as the ticket's requester", async () => {
    respondWith(ticketResponse(), ticketResponse(), ...readBackResponses())

    await provider.replyToConversation(TICKET_ID, {
      authorType: 'user',
      body: 'Here is the invoice number: INV-0042',
    })

    expect(callLines().slice(0, 2)).toEqual([`GET ${TICKET_PATH}`, `PUT ${TICKET_PATH}`])
    expect(callAt(1).body).toEqual({
      ticket: {
        comment: {
          body: 'Here is the invoice number: INV-0042',
          public: true,
          author_id: Number(CONTACT_ID),
        },
      },
    })
  })

  it('writes a user reply as the named contact without looking the ticket up', async () => {
    respondWith(ticketResponse(), ...readBackResponses())

    await provider.replyToConversation(TICKET_ID, {
      authorType: 'user',
      authorId: CONTACT_ID,
      body: 'Thanks',
    })

    expect(callLines()[0]).toBe(`PUT ${TICKET_PATH}`)
    expect(callAt(0).body).toEqual({
      ticket: { comment: { body: 'Thanks', public: true, author_id: Number(CONTACT_ID) } },
    })
  })

  it('throws status 404 for an unknown ticket', async () => {
    respondWith(notFound())

    await expect(
      provider.replyToConversation('999999', { authorType: 'admin', body: 'Hi' }),
    ).rejects.toMatchObject({
      status: 404,
      code: 'RecordNotFound',
      operation: 'replyToConversation',
    })
  })

  it('throws status 404 for a user reply to an unknown ticket (requester lookup)', async () => {
    respondWith(notFound())

    await expect(
      provider.replyToConversation('999999', { authorType: 'user', body: 'Hi' }),
    ).rejects.toMatchObject({ status: 404 })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('throws the 422 Zendesk answers for a closed ticket', async () => {
    respondWith(
      errorResponse(422, 'RecordInvalid', 'Record validation errors', {
        status: [
          { description: 'Status: closed prevents ticket update', error: 'ClosedPreventsUpdate' },
        ],
      }),
    )

    await expect(
      provider.replyToConversation(TICKET_ID, { authorType: 'admin', body: 'Hi' }),
    ).rejects.toThrow('Status: closed prevents ticket update')
  })

  it('returns what the write reported when the read-back fails, so a retry never posts twice', async () => {
    respondWith(
      ticketResponse({ status: 'pending' }),
      errorResponse(500, 'InternalError', 'Something went wrong'),
    )

    const conversation = await provider.replyToConversation(TICKET_ID, {
      authorType: 'admin',
      body: 'Anything else?',
    })

    expect(conversation).toMatchObject({ id: TICKET_ID, status: 'snoozed' })
    expect(conversation.messages).toBeUndefined()
  })

  it('throws when neither the read-back nor the write response can be read', async () => {
    respondWith(jsonResponse(200, {}), errorResponse(500, 'InternalError', 'Something went wrong'))

    await expect(
      provider.replyToConversation(TICKET_ID, { authorType: 'admin', body: 'Hi' }),
    ).rejects.toThrow('Zendesk replyToConversation returned a body that is not a ticket')
  })

  it.each([
    [
      'a user note',
      { authorType: 'user', body: 'Hi', note: true },
      /only admins can write internal notes/,
    ],
    [
      'an unknown author type',
      { authorType: 'bot', body: 'Hi' },
      /authorType must be 'user' or 'admin'/,
    ],
    [
      'a non-boolean note',
      { authorType: 'admin', body: 'Hi', note: 'yes' },
      /note must be a boolean/,
    ],
    ['a blank body', { authorType: 'admin', body: '' }, /body must be a non-empty string/],
    [
      'an email authorId',
      { authorType: 'user', authorId: 'ada@example.com', body: 'Hi' },
      /not an email address/,
    ],
    ['non-object params', null, /params must be an object/],
  ])('throws a TypeError for %s before any request', async (_label, params, message) => {
    const error = await rejectionOf(() =>
      provider.replyToConversation(
        TICKET_ID,
        params as unknown as Parameters<typeof provider.replyToConversation>[1],
      ),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws a TypeError for a malformed ticket id before any request', async () => {
    await expect(
      provider.replyToConversation('last', { authorType: 'admin', body: 'Hi' }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('closeConversation', () => {
  useZendeskTestEnv()

  /** The `/users/me.json` answer for the credentials' agent. */
  const me = (): Response =>
    jsonResponse(200, { user: zendeskUser({ id: Number(CREDENTIAL_AGENT_ID), role: 'admin' }) })

  it('solves an unassigned ticket, assigning it to the credentials agent', async () => {
    respondWith(
      ticketResponse({ status: 'open' }),
      me(),
      ticketResponse({ status: 'solved', assignee_id: Number(CREDENTIAL_AGENT_ID) }),
      ...readBackResponses({ status: 'solved', assignee_id: Number(CREDENTIAL_AGENT_ID) }),
    )

    const conversation = await provider.closeConversation(TICKET_ID)

    expect(callLines()).toEqual([
      `GET ${TICKET_PATH}`,
      'GET /api/v2/users/me.json',
      `PUT ${TICKET_PATH}`,
      `GET ${TICKET_PATH}`,
      `GET ${COMMENTS_PATH}`,
    ])
    expect(callAt(2).body).toEqual({
      ticket: { status: 'solved', assignee_id: Number(CREDENTIAL_AGENT_ID) },
    })
    expect(conversation).toMatchObject({
      id: TICKET_ID,
      status: 'closed',
      assigneeId: CREDENTIAL_AGENT_ID,
      messages: [firstMessage],
    })
  })

  it('looks the credentials agent up once per credentials', async () => {
    const close = createProvider()
    respondWith(
      ticketResponse(),
      me(),
      ticketResponse({ status: 'solved' }),
      ...readBackResponses(),
    )
    await close.closeConversation(TICKET_ID)
    respondWith(ticketResponse(), ticketResponse({ status: 'solved' }), ...readBackResponses())
    await close.closeConversation(TICKET_ID)

    expect(callLines().filter((line) => line.endsWith('/users/me.json'))).toHaveLength(1)

    process.env.ZENDESK_API_TOKEN = 'rotated-token'
    respondWith(
      ticketResponse(),
      me(),
      ticketResponse({ status: 'solved' }),
      ...readBackResponses(),
    )
    await close.closeConversation(TICKET_ID)

    expect(callLines().filter((line) => line.endsWith('/users/me.json'))).toHaveLength(2)
  })

  it('retries a failed credentials-agent lookup on the next close', async () => {
    const close = createProvider()
    respondWith(ticketResponse(), errorResponse(500, 'InternalError', 'Something went wrong'))
    await expect(close.closeConversation(TICKET_ID)).rejects.toMatchObject({ status: 500 })

    respondWith(
      ticketResponse(),
      me(),
      ticketResponse({ status: 'solved' }),
      ...readBackResponses({ status: 'solved' }),
    )
    await expect(close.closeConversation(TICKET_ID)).resolves.toMatchObject({ status: 'closed' })
    expect(callLines().filter((line) => line.endsWith('/users/me.json'))).toHaveLength(2)
  })

  it('refuses credentials that belong to an end user', async () => {
    respondWith(ticketResponse(), jsonResponse(200, { user: zendeskUser({ role: 'end-user' }) }))

    await expect(createProvider().closeConversation(TICKET_ID)).rejects.toThrow(
      'Zendesk closeConversation returned a body that is not an agent or admin user',
    )
    expect(callLines()).not.toContain(`PUT ${TICKET_PATH}`)
  })

  it('assigns an unassigned ticket to the named adminId without a lookup', async () => {
    respondWith(ticketResponse(), ticketResponse({ status: 'solved' }), ...readBackResponses())

    await provider.closeConversation(TICKET_ID, AGENT_ID)

    expect(callLines()[1]).toBe(`PUT ${TICKET_PATH}`)
    expect(callAt(1).body).toEqual({ ticket: { status: 'solved', assignee_id: Number(AGENT_ID) } })
  })

  it('assigns an unassigned ticket to createProvider({ adminId }) without a lookup', async () => {
    respondWith(ticketResponse(), ticketResponse({ status: 'solved' }), ...readBackResponses())

    await createProvider({ adminId: AGENT_ID }).closeConversation(TICKET_ID)

    expect(callAt(1).body).toEqual({ ticket: { status: 'solved', assignee_id: Number(AGENT_ID) } })
  })

  it('keeps the assignee of an assigned ticket', async () => {
    respondWith(
      ticketResponse({ status: 'open', assignee_id: 123 }),
      ticketResponse({ status: 'solved', assignee_id: 123 }),
      ...readBackResponses({ status: 'solved', assignee_id: 123 }),
    )

    const conversation = await provider.closeConversation(TICKET_ID, AGENT_ID)

    expect(callAt(1).body).toEqual({ ticket: { status: 'solved' } })
    expect(conversation.assigneeId).toBe('123')
  })

  it.each(['solved', 'closed'])('returns a %s ticket unchanged without writing', async (status) => {
    respondWith(ticketResponse({ status }), ...readBackResponses({ status }))

    const conversation = await provider.closeConversation(TICKET_ID)

    expect(callLines()).not.toContain(`PUT ${TICKET_PATH}`)
    expect(conversation).toMatchObject({ status: 'closed', messages: [firstMessage] })
  })

  it('throws status 404 for an unknown ticket', async () => {
    respondWith(notFound())

    await expect(provider.closeConversation('999999')).rejects.toMatchObject({
      status: 404,
      operation: 'closeConversation',
    })
  })

  it('returns what the write reported when the read-back fails', async () => {
    respondWith(
      ticketResponse({ assignee_id: 123 }),
      ticketResponse({ status: 'solved', assignee_id: 123 }),
      errorResponse(500, 'InternalError', 'Something went wrong'),
    )

    const conversation = await provider.closeConversation(TICKET_ID)

    expect(conversation).toMatchObject({ id: TICKET_ID, status: 'closed', assigneeId: '123' })
    expect(conversation.messages).toBeUndefined()
  })

  it('never throws after the close succeeded, even when no response can be read', async () => {
    respondWith(
      ticketResponse(),
      jsonResponse(200, {}),
      errorResponse(500, 'InternalError', 'Something went wrong'),
    )

    const conversation = await provider.closeConversation(TICKET_ID, AGENT_ID)

    expect(conversation).toMatchObject({ id: TICKET_ID, status: 'closed', assigneeId: AGENT_ID })
  })

  it.each([
    ['a malformed ticket id', 'abc', undefined],
    ['an email adminId', TICKET_ID, 'grace@acme.com'],
  ])('throws a TypeError for %s before any request', async (_label, id, adminId) => {
    await expect(provider.closeConversation(id, adminId)).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
