/**
 * Tests for the Novu subscriber and in-app feed operations.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import { createProvider, NovuApiError, type NovuMarkAs, NovuResponseError } from '../index.js'
import { jsonResponse, mockFetch, rejectionOf, requestAt } from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const originalEnv = process.env

/** A subscriber as Novu returns it. */
const rawSubscriber = {
  _id: '65f0c0ffee',
  _organizationId: 'org-1',
  subscriberId: 'user@example.com',
  email: 'user@example.com',
  firstName: 'Ada',
  lastName: null,
  phone: null,
  avatar: null,
  locale: 'en-US',
  data: { plan: 'pro' },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
}

/** The normalized form of {@link rawSubscriber}. */
const subscriber = {
  id: '65f0c0ffee',
  subscriberId: 'user@example.com',
  email: 'user@example.com',
  firstName: 'Ada',
  lastName: undefined,
  phone: undefined,
  avatar: undefined,
  locale: 'en-US',
  data: { plan: 'pro' },
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-02T00:00:00.000Z',
}

/** An in-app message as Novu returns it. */
const rawMessage = {
  _id: 'msg-1',
  content: 'Ada replied to your post',
  read: false,
  seen: true,
  createdAt: '2026-12-03T00:00:00.000Z',
  transactionId: 'tx-1',
  templateIdentifier: 'comment-added',
  payload: { postId: 'p-1' },
  channel: 'in_app',
}

/** The normalized form of {@link rawMessage}. */
const message = {
  id: 'msg-1',
  content: 'Ada replied to your post',
  read: false,
  seen: true,
  createdAt: '2026-12-03T00:00:00.000Z',
  transactionId: 'tx-1',
  workflowId: 'comment-added',
  payload: { postId: 'p-1' },
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  process.env = { ...originalEnv, NOVU_API_KEY: 'test-novu-key' }
  delete process.env.NOVU_BASE_URL
})

afterEach(() => {
  vi.unstubAllGlobals()
  process.env = originalEnv
})

describe('identifySubscriber', () => {
  it('posts the subscriber and returns the normalized stored subscriber', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: rawSubscriber }))

    const result = await createProvider().identifySubscriber({
      subscriberId: 'user@example.com',
      email: 'user@example.com',
      firstName: 'Ada',
      locale: 'en-US',
      data: { plan: 'pro' },
    })

    expect(result).toEqual(subscriber)
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/subscribers')
    expect(request.method).toBe('POST')
    expect(request.headers.get('authorization')).toBe('ApiKey test-novu-key')
    expect(request.body).toEqual({
      subscriberId: 'user@example.com',
      email: 'user@example.com',
      firstName: 'Ada',
      locale: 'en-US',
      data: { plan: 'pro' },
    })
  })

  it('requires a subscriberId', async () => {
    await expect(createProvider().identifySubscriber({ subscriberId: '' })).rejects.toThrow(
      'subscriberId must be a non-empty string',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a 2xx response without a subscriber', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: { acknowledged: true } }))

    const error = await rejectionOf(createProvider().identifySubscriber({ subscriberId: 'u' }))

    expect(error).toBeInstanceOf(NovuResponseError)
    expect((error as Error).message).toBe(
      'Novu identifySubscriber returned HTTP 201 without a subscriber',
    )
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'identifySubscriber',
      error: { name: 'NovuUnexpectedResponse' },
    })
  })
})

describe('getSubscriber', () => {
  it('reads one subscriber by URL-encoded ID', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: rawSubscriber }))

    await expect(createProvider().getSubscriber('user@example.com')).resolves.toEqual(subscriber)

    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/subscribers/user%40example.com')
    expect(request.method).toBe('GET')
    expect(request.body).toBeUndefined()
  })

  it('returns null on 404 without reporting a failure', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(404, { statusCode: 404, message: 'Subscriber not found', error: 'Not Found' }),
    )

    await expect(createProvider().getSubscriber('missing')).resolves.toBeNull()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws and reports other errors', async () => {
    mockFetch.mockResolvedValue(jsonResponse(500, { statusCode: 500, message: 'Internal' }))

    await expect(createProvider().getSubscriber('u')).rejects.toBeInstanceOf(NovuApiError)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'getSubscriber',
      error: { name: 'NovuHttp500' },
    })
  })

  it('reports a network failure', async () => {
    mockFetch.mockRejectedValue(new Error('ECONNRESET'))

    await expect(createProvider().getSubscriber('u')).rejects.toThrow('ECONNRESET')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'getSubscriber',
      error: { name: 'NovuNetworkError' },
    })
  })

  it('refuses a malformed 2xx subscriber', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: { subscriberId: 'u' } }))

    await expect(createProvider().getSubscriber('u')).rejects.toBeInstanceOf(NovuResponseError)
  })

  it('requires a subscriber ID', async () => {
    await expect(createProvider().getSubscriber('')).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('updateSubscriber', () => {
  it('puts the changed fields and returns the updated subscriber', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, { data: { ...rawSubscriber, firstName: 'Grace' } }),
    )

    const result = await createProvider().updateSubscriber('user@example.com', {
      firstName: 'Grace',
    })

    expect(result.firstName).toBe('Grace')
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/subscribers/user%40example.com')
    expect(request.method).toBe('PUT')
    expect(request.body).toEqual({ firstName: 'Grace' })
  })

  it('refuses a malformed 2xx response', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, {}))

    await expect(createProvider().updateSubscriber('u', { firstName: 'G' })).rejects.toThrow(
      'Novu updateSubscriber returned HTTP 200 without a subscriber',
    )
  })
})

describe('deleteSubscriber', () => {
  it('deletes the subscriber', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, { data: { acknowledged: true, status: 'deleted' } }),
    )

    await expect(createProvider().deleteSubscriber('user-1')).resolves.toBeUndefined()

    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/subscribers/user-1')
    expect(request.method).toBe('DELETE')
  })

  it('throws NovuApiError when the subscriber does not exist', async () => {
    mockFetch.mockResolvedValue(jsonResponse(404, { statusCode: 404, message: 'Not found' }))

    const error = await rejectionOf(createProvider().deleteSubscriber('missing'))

    expect(error).toBeInstanceOf(NovuApiError)
    expect((error as NovuApiError).status).toBe(404)
  })
})

describe('listSubscribers', () => {
  it('lists one page with paging query parameters', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        page: 1,
        pageSize: 50,
        totalCount: 51,
        hasMore: false,
        data: [rawSubscriber],
      }),
    )

    const page = await createProvider().listSubscribers({ page: 1, limit: 50 })

    expect(page).toEqual({
      data: [subscriber],
      page: 1,
      pageSize: 50,
      totalCount: 51,
      hasMore: false,
    })
    expect(requestAt().url).toBe('https://api.novu.co/v1/subscribers?page=1&limit=50')
  })

  it('omits unset paging parameters and fills paging defaults', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: [rawSubscriber], hasMore: true }))

    const page = await createProvider().listSubscribers()

    expect(requestAt().url).toBe('https://api.novu.co/v1/subscribers')
    expect(page).toEqual({
      data: [subscriber],
      page: 0,
      pageSize: 1,
      totalCount: undefined,
      hasMore: true,
    })
  })

  it('refuses a body without a list', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: null }))

    await expect(createProvider().listSubscribers()).rejects.toBeInstanceOf(NovuResponseError)
  })

  it('refuses a list with a malformed subscriber', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: [rawSubscriber, { email: 'x' }] }))

    await expect(createProvider().listSubscribers()).rejects.toBeInstanceOf(NovuResponseError)
  })
})

describe('listNotifications', () => {
  it('reads the subscriber feed with filters', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(200, {
        data: [rawMessage],
        page: 0,
        pageSize: 20,
        totalCount: 1,
        hasMore: false,
      }),
    )

    const page = await createProvider().listNotifications('user-1', {
      page: 0,
      limit: 20,
      read: false,
      seen: true,
      feedIdentifier: 'comments',
    })

    expect(page).toEqual({ data: [message], page: 0, pageSize: 20, totalCount: 1, hasMore: false })
    const request = requestAt()
    expect(request.method).toBe('GET')
    expect(request.url).toBe(
      'https://api.novu.co/v1/subscribers/user-1/notifications/feed?page=0&limit=20&read=false&seen=true&feedIdentifier=comments',
    )
  })

  it('normalizes sparse messages', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: [{ id: 'm-2', content: ['block'] }] }))

    const page = await createProvider().listNotifications('user-1')

    expect(page.data).toEqual([
      {
        id: 'm-2',
        content: '',
        read: false,
        seen: false,
        createdAt: undefined,
        transactionId: undefined,
        workflowId: undefined,
        payload: {},
      },
    ])
    expect(requestAt().url).toBe('https://api.novu.co/v1/subscribers/user-1/notifications/feed')
  })

  it('refuses a body without a list', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, 'not json-object'))

    const error = await rejectionOf(createProvider().listNotifications('user-1'))

    expect(error).toBeInstanceOf(NovuResponseError)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'listNotifications',
      error: { name: 'NovuUnexpectedResponse' },
    })
  })
})

describe('getUnseenCount', () => {
  it('reads the unseen count', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: { count: 7 } }))

    await expect(createProvider().getUnseenCount('user-1')).resolves.toBe(7)
    expect(requestAt().url).toBe(
      'https://api.novu.co/v1/subscribers/user-1/notifications/unseen?seen=false&limit=100',
    )
  })

  it('refuses a body without a count', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: {} }))

    await expect(createProvider().getUnseenCount('user-1')).rejects.toThrow(
      'Novu getUnseenCount returned HTTP 200 without a count',
    )
  })
})

describe('markNotifications', () => {
  it('marks one notification and returns the updated notifications', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: [{ ...rawMessage, read: true }] }))

    const result = await createProvider().markNotifications('user-1', 'msg-1', 'read')

    expect(result).toEqual([{ ...message, read: true }])
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/subscribers/user-1/messages/mark-as')
    expect(request.method).toBe('POST')
    expect(request.body).toEqual({ messageId: ['msg-1'], markAs: 'read' })
  })

  it('marks several notifications', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: [] }))

    await createProvider().markNotifications('user-1', ['m-1', 'm-2'], 'unseen')

    expect(requestAt().body).toEqual({ messageId: ['m-1', 'm-2'], markAs: 'unseen' })
  })

  it('rejects an unknown markAs value from a JavaScript caller', async () => {
    // Method parameters are bivariant, so this is how an untyped caller sees it.
    const untyped: {
      markNotifications(id: string, ids: string, markAs: string): Promise<unknown>
    } = createProvider()
    await expect(untyped.markNotifications('user-1', 'm-1', 'archived')).rejects.toThrow(
      'markAs must be one of read, seen, unread, unseen',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('accepts every documented markAs value', async () => {
    const values: NovuMarkAs[] = ['read', 'seen', 'unread', 'unseen']
    for (const markAs of values) {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { data: [] }))
      await expect(createProvider().markNotifications('user-1', 'm-1', markAs)).resolves.toEqual([])
    }
    expect(mockFetch).toHaveBeenCalledTimes(values.length)
  })

  it('requires at least one non-empty message ID', async () => {
    await expect(createProvider().markNotifications('user-1', [], 'read')).rejects.toThrow(
      'messageIds must name at least one notification',
    )
    await expect(createProvider().markNotifications('user-1', ['m-1', ''], 'read')).rejects.toThrow(
      'messageIds entry must be a non-empty string',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a body without a list', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: 3 }))

    await expect(
      createProvider().markNotifications('user-1', 'm-1', 'seen'),
    ).rejects.toBeInstanceOf(NovuResponseError)
  })
})

describe('markAllNotifications', () => {
  it('marks every notification of a feed and returns the count', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: 12 }))

    await expect(createProvider().markAllNotifications('user-1', 'seen', 'comments')).resolves.toBe(
      12,
    )

    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/subscribers/user-1/messages/mark-all')
    expect(request.method).toBe('POST')
    expect(request.body).toEqual({ markAs: 'seen', feedIdentifier: 'comments' })
  })

  it('marks across all feeds when no feed is named', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: 0 }))

    await createProvider().markAllNotifications('user-1', 'read')

    expect(requestAt().body).toEqual({ markAs: 'read' })
  })

  it('refuses a body without a count', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: '12' }))

    await expect(createProvider().markAllNotifications('user-1', 'read')).rejects.toBeInstanceOf(
      NovuResponseError,
    )
  })
})
