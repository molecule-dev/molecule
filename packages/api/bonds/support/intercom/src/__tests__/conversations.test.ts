/**
 * Tests for the Intercom conversation operations: mapping, create (+ title), reply, notes,
 * close, the default admin and the read-back fallback.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, IntercomApiError, provider } from '../index.js'
import {
  ADMIN_ID,
  callAt,
  callLines,
  CONTACT_ID,
  CONVERSATION_ID,
  CREATED_AT,
  CREATED_ISO,
  errorResponse,
  intercomConversation,
  intercomPart,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  TOKEN_ADMIN_ID,
  UPDATED_ISO,
  useIntercomTestEnv,
} from './helpers.js'

const CONVERSATION_PATH = `/conversations/${CONVERSATION_ID}`

/** The message `POST /conversations` answers with. */
const createdMessage = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    type: 'user_message',
    id: '403918330',
    created_at: CREATED_AT,
    body: 'Why was I charged twice?',
    message_type: 'inapp',
    conversation_id: CONVERSATION_ID,
    ...overrides,
  })

/** The admin `GET /me` answers with. */
const me = (id: unknown = TOKEN_ADMIN_ID): Response =>
  jsonResponse(200, { type: 'admin', id, email: 'owner@example.com', name: 'Owner' })

describe('getConversation', () => {
  useIntercomTestEnv()

  it('reads the conversation as plain text and maps only customer-visible messages', async () => {
    respondWith(
      jsonResponse(
        200,
        intercomConversation({ title: 'Billing question', admin_assignee_id: 991267 }, [
          intercomPart('1', 'assignment', null, { type: 'bot', id: '1' }),
          intercomPart('2', 'comment', 'Let me check that for you.', { type: 'bot', id: '1' }),
          intercomPart('3', 'note', 'Duplicate charge from the retry bug', {
            type: 'admin',
            id: ADMIN_ID,
          }),
          intercomPart('4', 'comment', 'Refunded — sorry!', { type: 'admin', id: ADMIN_ID }),
          intercomPart('5', 'note_and_reopen', 'Reopened to check', {
            type: 'admin',
            id: ADMIN_ID,
          }),
          intercomPart('6', 'comment', 'Thanks!', { type: 'lead', id: CONTACT_ID }),
          intercomPart('7', 'comment', '   ', { type: 'user', id: CONTACT_ID }),
          intercomPart('8', 'comment', 'From a team', { type: 'team', id: '42' }),
          intercomPart('9', 'comment', 'Mystery', { type: 'visitor_auto', id: 'x' }),
          intercomPart('10', 'close', 'Closing this — reply to reopen.', {
            type: 'admin',
            id: ADMIN_ID,
          }),
          intercomPart('11', 'participant_added', 'Someone joined', {
            type: 'admin',
            id: ADMIN_ID,
          }),
        ]),
      ),
    )

    const conversation = await provider.getConversation(CONVERSATION_ID)

    expect(callLines()).toEqual([`GET ${CONVERSATION_PATH}`])
    expect(callAt(0).query).toEqual({ display_as: 'plaintext' })
    expect(conversation).toEqual({
      id: CONVERSATION_ID,
      subject: 'Billing question',
      status: 'open',
      contactId: CONTACT_ID,
      assigneeId: '991267',
      createdAt: CREATED_ISO,
      updatedAt: UPDATED_ISO,
      messages: [
        {
          id: '403918330',
          authorType: 'user',
          authorId: CONTACT_ID,
          body: 'Why was I charged twice?',
          createdAt: CREATED_ISO,
        },
        {
          id: '2',
          authorType: 'bot',
          authorId: '1',
          body: 'Let me check that for you.',
          createdAt: UPDATED_ISO,
        },
        {
          id: '4',
          authorType: 'admin',
          authorId: ADMIN_ID,
          body: 'Refunded — sorry!',
          createdAt: UPDATED_ISO,
        },
        {
          id: '6',
          authorType: 'user',
          authorId: CONTACT_ID,
          body: 'Thanks!',
          createdAt: UPDATED_ISO,
        },
        {
          id: '8',
          authorType: 'admin',
          authorId: '42',
          body: 'From a team',
          createdAt: UPDATED_ISO,
        },
        {
          id: '10',
          authorType: 'admin',
          authorId: ADMIN_ID,
          body: 'Closing this — reply to reopen.',
          createdAt: UPDATED_ISO,
        },
      ],
    })
    expect(JSON.stringify(conversation)).not.toContain('retry bug')
    expect(JSON.stringify(conversation)).not.toContain('Reopened to check')
  })

  it('uses the source subject when there is no title, and reads each state', async () => {
    respondWith(
      jsonResponse(
        200,
        intercomConversation({ state: 'snoozed', source: { subject: 'Re: invoice' } }),
      ),
      jsonResponse(200, intercomConversation({ state: 'closed', open: false })),
    )

    const snoozed = await provider.getConversation(CONVERSATION_ID)
    const closed = await provider.getConversation(CONVERSATION_ID)

    expect(snoozed).toMatchObject({ subject: 'Re: invoice', status: 'snoozed', messages: [] })
    expect(closed).toMatchObject({ id: CONVERSATION_ID, status: 'closed' })
    expect(closed).not.toHaveProperty('subject')
  })

  it('falls back to the open flag for a state it does not know', async () => {
    respondWith(
      jsonResponse(200, intercomConversation({ state: 'pending', open: false })),
      jsonResponse(200, intercomConversation({ state: undefined, open: true })),
    )

    expect((await provider.getConversation(CONVERSATION_ID))?.status).toBe('closed')
    expect((await provider.getConversation(CONVERSATION_ID))?.status).toBe('open')
  })

  it('leaves out an unassigned admin, a missing contact and missing timestamps', async () => {
    respondWith(
      jsonResponse(200, {
        type: 'conversation',
        id: 147258369,
        state: 'open',
        admin_assignee_id: 0,
        contacts: { contacts: [] },
      }),
    )

    await expect(provider.getConversation(CONVERSATION_ID)).resolves.toEqual({
      id: CONVERSATION_ID,
      status: 'open',
      messages: [],
    })
  })

  it('resolves null when Intercom has no conversation with that id', async () => {
    respondWith(errorResponse(404, 'not_found', 'Resource Not Found'))

    await expect(provider.getConversation(CONVERSATION_ID)).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws when the body is not a conversation', async () => {
    respondWith(jsonResponse(200, { type: 'conversation' }))

    await expect(provider.getConversation(CONVERSATION_ID)).rejects.toThrow(
      'Intercom getConversation returned a body that is not a conversation',
    )
  })

  it.each(['last', 'abc', '', '12/34', ' 12'])(
    'throws a TypeError for the non-numeric id %j without calling Intercom',
    async (id) => {
      await expect(provider.getConversation(id)).rejects.toThrow(
        /must be an Intercom conversation id \(a string of digits\)/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    },
  )
})

describe('createConversation', () => {
  useIntercomTestEnv()

  it('starts the conversation as the contact and reads it back as plain text', async () => {
    respondWith(createdMessage(), jsonResponse(200, intercomConversation()))

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      body: 'Why was I charged twice?',
    })

    expect(callLines()).toEqual(['POST /conversations', `GET ${CONVERSATION_PATH}`])
    expect(callAt(0).body).toEqual({
      from: { type: 'contact', id: CONTACT_ID },
      body: 'Why was I charged twice?',
    })
    expect(callAt(1).query).toEqual({ display_as: 'plaintext' })
    expect(conversation).toMatchObject({
      id: CONVERSATION_ID,
      status: 'open',
      contactId: CONTACT_ID,
      messages: [{ id: '403918330', authorType: 'user', body: 'Why was I charged twice?' }],
    })
  })

  it('sets the subject as the conversation title', async () => {
    respondWith(
      createdMessage(),
      jsonResponse(200, intercomConversation({ title: 'Billing question' })),
      jsonResponse(200, intercomConversation({ title: 'Billing question' })),
    )

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      body: 'Why was I charged twice?',
      subject: 'Billing question',
    })

    expect(callLines()).toEqual([
      'POST /conversations',
      `PUT ${CONVERSATION_PATH}`,
      `GET ${CONVERSATION_PATH}`,
    ])
    expect(callAt(1).body).toEqual({ title: 'Billing question' })
    expect(conversation.subject).toBe('Billing question')
  })

  it('returns the conversation without a subject (never throws) when titling fails', async () => {
    respondWith(
      createdMessage(),
      errorResponse(400, 'parameter_invalid', 'title is invalid'),
      jsonResponse(200, intercomConversation()),
    )

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      body: 'Hi',
      subject: 'Billing question',
    })

    expect(conversation.id).toBe(CONVERSATION_ID)
    expect(conversation.subject).toBeUndefined()
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'createConversation',
        error: { name: 'IntercomHttp400' },
      }),
    )
  })

  it('returns what the create reported when reading back fails', async () => {
    respondWith(
      createdMessage(),
      jsonResponse(200, intercomConversation({ title: 'Billing question' })),
      errorResponse(503, 'service_unavailable', 'Try again'),
    )

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      body: 'Why was I charged twice?',
      subject: 'Billing question',
    })

    expect(conversation).toEqual({
      id: CONVERSATION_ID,
      status: 'open',
      contactId: CONTACT_ID,
      subject: 'Billing question',
      createdAt: CREATED_ISO,
      messages: [
        {
          id: '403918330',
          authorType: 'user',
          authorId: CONTACT_ID,
          body: 'Why was I charged twice?',
          createdAt: CREATED_ISO,
        },
      ],
    })
    expect(trackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'IntercomHttp503' } }),
    )
  })

  it('falls back without messages or a subject when the create reported neither', async () => {
    respondWith(
      createdMessage({ id: undefined, created_at: undefined }),
      errorResponse(400, 'parameter_invalid', 'title is invalid'),
      errorResponse(404, 'not_found', 'Resource Not Found'),
    )

    const conversation = await provider.createConversation({
      contactId: CONTACT_ID,
      body: 'Hi',
      subject: 'Billing question',
    })

    expect(conversation).toEqual({ id: CONVERSATION_ID, status: 'open', contactId: CONTACT_ID })
    expect(trackBondFailure).toHaveBeenCalledWith({
      bond: 'support-intercom',
      operation: 'createConversation',
      error: { name: 'IntercomReadBackMissing' },
    })
  })

  it('rethrows a non-Intercom failure while setting the title', async () => {
    mockFetch.mockImplementationOnce(async () => {
      delete process.env.INTERCOM_ACCESS_TOKEN
      return createdMessage()
    })

    await expect(
      provider.createConversation({ contactId: CONTACT_ID, body: 'Hi', subject: 'Billing' }),
    ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    expect(callLines()).toEqual(['POST /conversations'])
  })

  it('rethrows a non-Intercom failure during the read-back', async () => {
    mockFetch.mockImplementationOnce(async () => {
      delete process.env.INTERCOM_ACCESS_TOKEN
      return createdMessage()
    })

    await expect(
      provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' }),
    ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
    expect(callLines()).toEqual(['POST /conversations'])
  })

  it('throws when the create answer names no conversation', async () => {
    respondWith(createdMessage({ conversation_id: undefined }))

    await expect(
      provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' }),
    ).rejects.toThrow(
      'Intercom createConversation returned a body that is not a message with a conversation_id',
    )
    expect(callLines()).toEqual(['POST /conversations'])
  })

  it('throws Intercom’s 404 when the contact does not exist', async () => {
    respondWith(errorResponse(404, 'not_found', 'User Not Found'))

    await expect(
      provider.createConversation({ contactId: CONTACT_ID, body: 'Hi' }),
    ).rejects.toMatchObject({ status: 404, code: 'not_found', operation: 'createConversation' })
  })

  it.each([
    ['params that are not an object', null, /params must be an object/],
    ['an email as contactId', { contactId: 'ada@example.com', body: 'Hi' }, /not an email address/],
    ['a blank body', { contactId: CONTACT_ID, body: ' \n ' }, /body must be a non-empty string/],
    [
      'a blank subject',
      { contactId: CONTACT_ID, body: 'Hi', subject: '' },
      /subject must be a non-empty string/,
    ],
  ])('throws a TypeError for %s without calling Intercom', async (_label, params, message) => {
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

describe('replyToConversation', () => {
  useIntercomTestEnv()

  it('replies as the named admin and reads the conversation back', async () => {
    const part = intercomPart('20', 'comment', 'Refunded — sorry!', { type: 'admin', id: ADMIN_ID })
    respondWith(
      jsonResponse(200, intercomConversation({}, [part])),
      jsonResponse(200, intercomConversation({}, [part])),
    )

    const conversation = await provider.replyToConversation(CONVERSATION_ID, {
      authorType: 'admin',
      authorId: ADMIN_ID,
      body: 'Refunded — sorry!',
    })

    expect(callLines()).toEqual([`POST ${CONVERSATION_PATH}/reply`, `GET ${CONVERSATION_PATH}`])
    expect(callAt(0).body).toEqual({
      message_type: 'comment',
      type: 'admin',
      admin_id: ADMIN_ID,
      body: 'Refunded — sorry!',
    })
    expect(conversation.messages?.at(-1)).toMatchObject({
      authorType: 'admin',
      body: 'Refunded — sorry!',
    })
  })

  it('writes an internal note as an admin', async () => {
    respondWith(
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await provider.replyToConversation(CONVERSATION_ID, {
      authorType: 'admin',
      authorId: ADMIN_ID,
      body: 'Duplicate charge',
      note: true,
    })

    expect(callAt(0).body).toEqual({
      message_type: 'note',
      type: 'admin',
      admin_id: ADMIN_ID,
      body: 'Duplicate charge',
    })
  })

  it('replies as the named contact', async () => {
    respondWith(
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await provider.replyToConversation(CONVERSATION_ID, {
      authorType: 'user',
      authorId: CONTACT_ID,
      body: 'Invoice INV-0042',
    })

    expect(callAt(0).body).toEqual({
      message_type: 'comment',
      type: 'user',
      intercom_user_id: CONTACT_ID,
      body: 'Invoice INV-0042',
    })
  })

  it("replies as the conversation's contact when no authorId is given", async () => {
    respondWith(
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await provider.replyToConversation(CONVERSATION_ID, { authorType: 'user', body: 'Hello?' })

    expect(callLines()).toEqual([
      `GET ${CONVERSATION_PATH}`,
      `POST ${CONVERSATION_PATH}/reply`,
      `GET ${CONVERSATION_PATH}`,
    ])
    expect(callAt(1).body).toMatchObject({ type: 'user', intercom_user_id: CONTACT_ID })
  })

  it('throws a TypeError when the conversation has no contact to reply as', async () => {
    respondWith(jsonResponse(200, intercomConversation({ contacts: { contacts: [] } })))

    await expect(
      provider.replyToConversation(CONVERSATION_ID, { authorType: 'user', body: 'Hello?' }),
    ).rejects.toThrow(
      new TypeError(
        `conversation ${CONVERSATION_ID} has no contact to reply as — pass authorId (the contact id)`,
      ),
    )
    expect(callLines()).toEqual([`GET ${CONVERSATION_PATH}`])
  })

  it('throws when the contact lookup answer is not a conversation', async () => {
    respondWith(jsonResponse(200, 'nope'))

    await expect(
      provider.replyToConversation(CONVERSATION_ID, { authorType: 'user', body: 'Hello?' }),
    ).rejects.toThrow('Intercom replyToConversation returned a body that is not a conversation')
  })

  it('throws Intercom’s 404 when the conversation does not exist', async () => {
    respondWith(errorResponse(404, 'not_found', 'Resource Not Found'))

    await expect(
      provider.replyToConversation(CONVERSATION_ID, {
        authorType: 'admin',
        authorId: ADMIN_ID,
        body: 'Hi',
      }),
    ).rejects.toMatchObject({ status: 404, operation: 'replyToConversation' })
  })

  it('returns what the reply reported, without messages, when reading back fails', async () => {
    respondWith(
      jsonResponse(
        200,
        intercomConversation({}, [
          intercomPart('20', 'comment', '<p>Hi</p>', { type: 'admin', id: ADMIN_ID }),
        ]),
      ),
      errorResponse(500, 'server_error', 'Server Error'),
    )

    const conversation = await provider.replyToConversation(CONVERSATION_ID, {
      authorType: 'admin',
      authorId: ADMIN_ID,
      body: 'Hi',
    })

    expect(conversation).toEqual({
      id: CONVERSATION_ID,
      status: 'open',
      contactId: CONTACT_ID,
      createdAt: CREATED_ISO,
      updatedAt: UPDATED_ISO,
    })
  })

  it('throws when both the read-back and the reply answer are unusable', async () => {
    respondWith(jsonResponse(200, {}), errorResponse(500, 'server_error', 'Server Error'))

    await expect(
      provider.replyToConversation(CONVERSATION_ID, {
        authorType: 'admin',
        authorId: ADMIN_ID,
        body: 'Hi',
      }),
    ).rejects.toThrow('Intercom replyToConversation returned a body that is not a conversation')
  })

  it.each([
    [
      'a user note',
      { authorType: 'user', body: 'x', note: true },
      /only admins can write internal notes/,
    ],
    [
      'an unknown author type',
      { authorType: 'bot', body: 'x' },
      /authorType must be 'user' or 'admin'/,
    ],
    [
      'a non-boolean note',
      { authorType: 'admin', body: 'x', note: 'yes' },
      /note must be a boolean/,
    ],
    ['a blank body', { authorType: 'admin', body: '' }, /body must be a non-empty string/],
    [
      'a malformed authorId',
      { authorType: 'admin', body: 'x', authorId: '1/2' },
      /authorId must be an Intercom id/,
    ],
    ['params that are not an object', undefined, /params must be an object/],
  ])('throws a TypeError for %s without calling Intercom', async (_label, params, message) => {
    const error = await rejectionOf(() =>
      provider.replyToConversation(
        CONVERSATION_ID,
        params as unknown as Parameters<typeof provider.replyToConversation>[1],
      ),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toMatch(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('throws a TypeError for a malformed conversation id without calling Intercom', async () => {
    await expect(
      provider.replyToConversation('last', { authorType: 'admin', authorId: ADMIN_ID, body: 'x' }),
    ).rejects.toBeInstanceOf(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('the default admin', () => {
  useIntercomTestEnv()

  it("replies as the token's admin, looked up once per token", async () => {
    const support = createProvider()
    respondWith(
      me(),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation({ state: 'closed', open: false })),
    )

    await support.replyToConversation(CONVERSATION_ID, { authorType: 'admin', body: 'Hi' })
    await support.closeConversation(CONVERSATION_ID)

    expect(callLines()).toEqual([
      'GET /me',
      `POST ${CONVERSATION_PATH}/reply`,
      `GET ${CONVERSATION_PATH}`,
      `POST ${CONVERSATION_PATH}/parts`,
      `GET ${CONVERSATION_PATH}`,
    ])
    expect(callAt(1).body).toMatchObject({ admin_id: TOKEN_ADMIN_ID })
    expect(callAt(3).body).toMatchObject({ admin_id: TOKEN_ADMIN_ID })
  })

  it('looks the admin up again when the token changes', async () => {
    const support = createProvider()
    respondWith(
      me(),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
      me(555),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await support.replyToConversation(CONVERSATION_ID, { authorType: 'admin', body: 'One' })
    process.env.INTERCOM_ACCESS_TOKEN = 'another-workspace-token'
    await support.replyToConversation(CONVERSATION_ID, { authorType: 'admin', body: 'Two' })

    expect(callLines().filter((line) => line === 'GET /me')).toHaveLength(2)
    expect(callAt(4).body).toMatchObject({ admin_id: '555' })
  })

  it('retries the lookup on the next call after a failed one', async () => {
    const support = createProvider()
    respondWith(
      errorResponse(401, 'unauthorized', 'Access Token Invalid'),
      me(),
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await expect(support.closeConversation(CONVERSATION_ID)).rejects.toMatchObject({
      status: 401,
      operation: 'closeConversation',
    })
    await support.closeConversation(CONVERSATION_ID)

    expect(callLines()).toEqual([
      'GET /me',
      'GET /me',
      `POST ${CONVERSATION_PATH}/parts`,
      `GET ${CONVERSATION_PATH}`,
    ])
  })

  it('throws when the /me answer is not an admin', async () => {
    respondWith(jsonResponse(200, { type: 'admin' }))

    await expect(createProvider().closeConversation(CONVERSATION_ID)).rejects.toThrow(
      'Intercom closeConversation returned a body that is not an admin',
    )
  })

  it('uses createProvider({ adminId }) without looking anything up', async () => {
    respondWith(
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await createProvider({ adminId: ADMIN_ID }).replyToConversation(CONVERSATION_ID, {
      authorType: 'admin',
      body: 'Hi',
    })

    expect(callLines()[0]).toBe(`POST ${CONVERSATION_PATH}/reply`)
    expect(callAt(0).body).toMatchObject({ admin_id: ADMIN_ID })
  })

  it('lets a call name its admin over createProvider({ adminId })', async () => {
    respondWith(
      jsonResponse(200, intercomConversation()),
      jsonResponse(200, intercomConversation()),
    )

    await createProvider({ adminId: ADMIN_ID }).closeConversation(CONVERSATION_ID, '123')

    expect(callAt(0).body).toMatchObject({ admin_id: '123' })
  })

  it('refuses a malformed adminId option when the provider is created', () => {
    expect(() => createProvider({ adminId: 'owner@example.com' })).toThrow(TypeError)
    expect(() => createProvider({ adminId: '' })).toThrow(/adminId must be an Intercom id/)
  })
})

describe('closeConversation', () => {
  useIntercomTestEnv()

  it('closes the conversation as the named admin and reads it back', async () => {
    const closed = intercomConversation({ state: 'closed', open: false })
    respondWith(jsonResponse(200, closed), jsonResponse(200, closed))

    const conversation = await provider.closeConversation(CONVERSATION_ID, ADMIN_ID)

    expect(callLines()).toEqual([`POST ${CONVERSATION_PATH}/parts`, `GET ${CONVERSATION_PATH}`])
    expect(callAt(0).body).toEqual({ message_type: 'close', type: 'admin', admin_id: ADMIN_ID })
    expect(conversation.status).toBe('closed')
  })

  it('returns what the close reported when reading back fails', async () => {
    respondWith(
      jsonResponse(200, intercomConversation({ state: 'closed', open: false })),
      errorResponse(502, 'bad_gateway', 'Bad Gateway'),
    )

    const conversation = await provider.closeConversation(CONVERSATION_ID, ADMIN_ID)

    expect(conversation).toMatchObject({ id: CONVERSATION_ID, status: 'closed' })
    expect(conversation.messages).toBeUndefined()
  })

  it('throws Intercom’s 404 when the conversation does not exist', async () => {
    respondWith(errorResponse(404, 'not_found', 'Resource Not Found'))

    await expect(provider.closeConversation(CONVERSATION_ID, ADMIN_ID)).rejects.toBeInstanceOf(
      IntercomApiError,
    )
  })

  it('throws a TypeError for a malformed id or adminId without calling Intercom', async () => {
    await expect(provider.closeConversation('abc', ADMIN_ID)).rejects.toBeInstanceOf(TypeError)
    await expect(provider.closeConversation(CONVERSATION_ID, '../me')).rejects.toThrow(
      /closeConversation adminId must be an Intercom id/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})
