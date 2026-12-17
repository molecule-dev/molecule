/**
 * Tests for the Novu notifications provider: the core `send()` channel and
 * the workflow trigger operations.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  createProvider,
  NOVU_MAX_BULK_TRIGGERS,
  NovuApiError,
  NovuResponseError,
  NovuTimeoutError,
  NovuTriggerError,
  type NovuTriggerRequest,
  provider,
} from '../index.js'
import {
  hangUntilAborted,
  jsonResponse,
  mockFetch,
  processedTrigger,
  rejectionOf,
  requestAt,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const originalEnv = process.env

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  process.env = { ...originalEnv, NOVU_API_KEY: 'test-novu-key' }
  delete process.env.NOVU_BASE_URL
  delete process.env.NOVU_WORKFLOW_ID
  delete process.env.NOVU_SUBSCRIBER_ID
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  process.env = originalEnv
})

describe('provider shape', () => {
  const methods = [
    'send',
    'trigger',
    'bulkTrigger',
    'cancelTrigger',
    'identifySubscriber',
    'getSubscriber',
    'updateSubscriber',
    'deleteSubscriber',
    'listSubscribers',
    'listNotifications',
    'getUnseenCount',
    'markNotifications',
    'markAllNotifications',
  ] as const

  it('names the channel "novu" and exposes every operation', () => {
    const created = createProvider()
    expect(created.name).toBe('novu')
    for (const method of methods) expect(typeof created[method]).toBe('function')
  })

  it('exports a ready env-configured provider with the same shape', () => {
    expect(provider.name).toBe('novu')
    for (const method of methods) expect(typeof provider[method]).toBe('function')
  })

  it('makes no request when created or imported', () => {
    createProvider()
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('works with destructured methods (no `this` binding)', async () => {
    mockFetch.mockResolvedValue(processedTrigger())
    const { trigger } = createProvider()
    await expect(trigger({ workflowId: 'welcome', to: 'user-1' })).resolves.toMatchObject({
      status: 'processed',
    })
  })
})

describe('send', () => {
  beforeEach(() => {
    process.env.NOVU_WORKFLOW_ID = 'ops-alert'
    process.env.NOVU_SUBSCRIBER_ID = 'ops-team'
  })

  it('triggers the default workflow for the default subscriber with subject and body', async () => {
    mockFetch.mockResolvedValue(processedTrigger('tx-42'))

    const result = await createProvider().send({ subject: 'Deploy', body: 'v2 is live' })

    expect(result).toEqual({ success: true, transactionId: 'tx-42' })
    expect(mockFetch).toHaveBeenCalledTimes(1)
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/events/trigger')
    expect(request.method).toBe('POST')
    expect(request.redirect).toBe('error')
    expect(request.headers.get('authorization')).toBe('ApiKey test-novu-key')
    expect(request.headers.get('content-type')).toBe('application/json')
    expect(request.headers.get('accept')).toBe('application/json')
    expect(request.signal).toBeInstanceOf(AbortSignal)
    expect(request.body).toEqual({
      name: 'ops-alert',
      to: 'ops-team',
      payload: { subject: 'Deploy', body: 'v2 is live' },
    })
  })

  it('routes by metadata.novu and never forwards other metadata', async () => {
    mockFetch.mockResolvedValue(processedTrigger())

    await createProvider().send({
      subject: 'New comment',
      body: 'Ada replied',
      metadata: {
        userEmail: 'private@example.com',
        novu: {
          workflowId: 'comment-added',
          to: [{ subscriberId: 'user-1', email: 'ada@example.com' }, 'user-2'],
          payload: { postId: 'p-1', subject: 'ignored', body: 'ignored' },
          overrides: { email: { replyTo: 'no-reply@example.com' } },
          transactionId: 'comment-c-1',
        },
      },
    })

    expect(requestAt().body).toEqual({
      name: 'comment-added',
      to: [{ subscriberId: 'user-1', email: 'ada@example.com' }, 'user-2'],
      payload: { postId: 'p-1', subject: 'New comment', body: 'Ada replied' },
      overrides: { email: { replyTo: 'no-reply@example.com' } },
      transactionId: 'comment-c-1',
    })
  })

  it('prefers the config defaults over the environment', async () => {
    mockFetch.mockResolvedValue(processedTrigger())

    await createProvider({
      workflowId: 'config-flow',
      to: { type: 'Topic', topicKey: 'on-call' },
    }).send({ subject: 'S', body: 'B' })

    expect(requestAt().body).toMatchObject({
      name: 'config-flow',
      to: { type: 'Topic', topicKey: 'on-call' },
    })
  })

  it('fails open with a config-missing error when no workflow is configured', async () => {
    delete process.env.NOVU_WORKFLOW_ID

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('NOVU_WORKFLOW_ID is not set')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuNotConfigured' },
    })
  })

  it('fails open with a config-missing error when no recipient is configured', async () => {
    delete process.env.NOVU_SUBSCRIBER_ID

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('NOVU_SUBSCRIBER_ID is not set')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('fails open without calling Novu when NOVU_API_KEY is missing', async () => {
    delete process.env.NOVU_API_KEY

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result.success).toBe(false)
    expect(result.error).toContain('NOVU_API_KEY is not set')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuNotConfigured' },
    })
  })

  it('refuses a malformed metadata.novu.to instead of notifying the default subscriber', async () => {
    const result = await createProvider().send({
      subject: 'S',
      body: 'B',
      metadata: { novu: { to: [] } },
    })

    expect(result.success).toBe(false)
    expect(result.error).toContain('metadata.novu.to must be')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuInvalidNotification' },
    })
  })

  it.each([
    [{ novu: 'comment-added' }, 'metadata.novu must be an object'],
    [{ novu: { workflowId: '' } }, 'metadata.novu.workflowId must be a non-empty string'],
    [{ novu: { payload: ['x'] } }, 'metadata.novu.payload must be an object'],
    [{ novu: { overrides: 'x' } }, 'metadata.novu.overrides must be an object'],
    [{ novu: { transactionId: 7 } }, 'metadata.novu.transactionId must be a non-empty string'],
    [{ novu: { to: { email: 'no-id@example.com' } } }, 'metadata.novu.to must be'],
  ])('rejects malformed metadata %j', async (metadata, message) => {
    const result = await createProvider().send({ subject: 'S', body: 'B', metadata })

    expect(result.success).toBe(false)
    expect(result.error).toContain(message)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a malformed config.to', async () => {
    const result = await createProvider({ to: [] }).send({ subject: 'S', body: 'B' })

    expect(result).toEqual({ success: false, error: expect.stringContaining('config.to must be') })
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a blank config.workflowId', async () => {
    const result = await createProvider({ workflowId: '   ' }).send({ subject: 'S', body: 'B' })

    expect(result.error).toBe('workflowId must be a non-empty string')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports a Novu 4xx as a failed result and in telemetry', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, {
        statusCode: 422,
        message: 'workflow_not_found',
        error: 'Unprocessable Entity',
      }),
    )

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result).toEqual({
      success: false,
      error: 'Novu API error 422 (Unprocessable Entity): workflow_not_found',
    })
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuHttp422' },
    })
  })

  it('reports an acknowledged-but-unprocessed trigger as a failure', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(201, {
        data: { acknowledged: true, status: 'trigger_not_active', transactionId: 'tx-9' },
      }),
    )

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result.success).toBe(false)
    expect(result.error).toBe(
      'Novu did not process workflow "ops-alert" (status: trigger_not_active) — activate the workflow in the Novu dashboard for this environment.',
    )
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuTriggerNotProcessed' },
      detail: 'trigger_not_active',
    })
  })

  it('reports a network failure as a failed result and in telemetry', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'))

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result).toEqual({ success: false, error: 'fetch failed' })
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuNetworkError' },
    })
  })

  it('handles a non-Error rejection', async () => {
    mockFetch.mockRejectedValue('socket hang up')

    const result = await createProvider().send({ subject: 'S', body: 'B' })

    expect(result).toEqual({ success: false, error: 'socket hang up' })
  })

  it('fails open when Novu does not answer within timeoutMs', async () => {
    vi.useFakeTimers()
    hangUntilAborted()

    const pending = createProvider({ timeoutMs: 300 }).send({ subject: 'S', body: 'B' })
    await vi.advanceTimersByTimeAsync(300)
    const result = await pending

    expect(result).toEqual({
      success: false,
      error: 'Novu send request timed out after 300 ms',
    })
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'send',
      error: { name: 'NovuTimeout' },
    })
  })
})

describe('trigger', () => {
  it('sends the full trigger body and resolves the processed result', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(201, {
        data: { acknowledged: true, status: 'processed', transactionId: 'my-tx' },
      }),
    )

    const result = await createProvider().trigger({
      workflowId: 'welcome',
      to: { subscriberId: 'user-1', email: 'ada@example.com', firstName: 'Ada' },
      payload: { plan: 'pro' },
      overrides: { email: { subject: 'Hi' } },
      transactionId: 'my-tx',
      actor: 'admin-1',
      tenant: { identifier: 'acme', name: 'Acme' },
    })

    expect(result).toEqual({
      acknowledged: true,
      status: 'processed',
      transactionId: 'my-tx',
      errors: [],
    })
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/events/trigger')
    expect(request.method).toBe('POST')
    expect(request.body).toEqual({
      name: 'welcome',
      to: { subscriberId: 'user-1', email: 'ada@example.com', firstName: 'Ada' },
      payload: { plan: 'pro' },
      overrides: { email: { subject: 'Hi' } },
      transactionId: 'my-tx',
      actor: 'admin-1',
      tenant: { identifier: 'acme', name: 'Acme' },
    })
  })

  it('defaults the payload to an empty object', async () => {
    mockFetch.mockResolvedValue(processedTrigger())

    await createProvider().trigger({ workflowId: 'welcome', to: 'user-1' })

    expect(requestAt().body).toEqual({ name: 'welcome', to: 'user-1', payload: {} })
  })

  const invalidTriggers: Array<[NovuTriggerRequest, string]> = [
    [{ workflowId: '', to: 'user-1' }, 'workflowId must be a non-empty string'],
    [{ workflowId: 'welcome', to: '' }, 'to must be'],
    [{ workflowId: 'welcome', to: [] }, 'to must be'],
    [{ workflowId: 'welcome', to: { type: 'Topic', topicKey: '' } }, 'to must be'],
  ]

  it.each(invalidTriggers)('validates %j before calling Novu', async (request, message) => {
    const error = await rejectionOf(createProvider().trigger(request))

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toContain(message)
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('throws NovuTriggerError when Novu acknowledges but does not process', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(201, {
        data: {
          acknowledged: true,
          status: 'error',
          transactionId: 'tx-3',
          error: ['Subscriber is missing a phone number'],
        },
      }),
    )

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'sms', to: 'u-1' }))

    expect(error).toBeInstanceOf(NovuTriggerError)
    if (!(error instanceof NovuTriggerError)) throw new Error('unreachable')
    expect(error.triggerStatus).toBe('error')
    expect(error.transactionId).toBe('tx-3')
    expect(error.errors).toEqual(['Subscriber is missing a phone number'])
    expect(error.message).toBe(
      'Novu did not process workflow "sms" (status: error): Subscriber is missing a phone number',
    )
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'trigger',
      error: { name: 'NovuTriggerNotProcessed' },
      detail: 'error',
    })
  })

  it('never reports a delivery Novu did not confirm (missing status)', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: { acknowledged: true } }))

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect(error).toBeInstanceOf(NovuTriggerError)
    expect((error as NovuTriggerError).triggerStatus).toBe('unknown')
  })

  it('accepts a string error field on the trigger result', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(201, { data: { acknowledged: false, status: 'error', error: 'boom' } }),
    )

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as NovuTriggerError).errors).toEqual(['boom'])
  })

  it('throws the tagged config-missing error when NOVU_API_KEY is unset', async () => {
    delete process.env.NOVU_API_KEY

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect(error).toBeInstanceOf(Error)
    expect((error as { statusCode?: number }).statusCode).toBe(503)
    expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
    expect((error as Error).message).toContain('NOVU_API_KEY is not set')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'trigger',
      error: { name: 'NovuNotConfigured' },
    })
  })

  it('treats an empty NOVU_API_KEY as missing', async () => {
    process.env.NOVU_API_KEY = ''

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as { errorKey?: string }).errorKey).toBe('config.notConfigured')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('maps a 401 to an untagged NovuApiError and reports it', async () => {
    const body = { statusCode: 401, message: 'API Key not found', error: 'Unauthorized' }
    mockFetch.mockResolvedValue(jsonResponse(401, body))

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect(error).toBeInstanceOf(NovuApiError)
    if (!(error instanceof NovuApiError)) throw new Error('unreachable')
    expect(error.name).toBe('NovuApiError')
    expect(error.status).toBe(401)
    expect(error.code).toBe('Unauthorized')
    expect(error.body).toEqual({
      statusCode: 401,
      messages: ['API Key not found'],
      error: 'Unauthorized',
    })
    expect(error.retryAfter).toBeUndefined()
    expect(error.message).toBe('Novu API error 401 (Unauthorized): API Key not found')
    // Not a tagged molecule error: the API middleware must NOT echo Novu's status.
    expect((error as { statusCode?: unknown }).statusCode).toBeUndefined()
    expect((error as { errorKey?: unknown }).errorKey).toBeUndefined()
    // Telemetry carries the class only, never the message.
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'trigger',
      error: { name: 'NovuHttp401' },
    })
  })

  it('maps a non-JSON 5xx (a gateway page) to a NovuApiError', async () => {
    mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect(error).toBeInstanceOf(NovuApiError)
    if (!(error instanceof NovuApiError)) throw new Error('unreachable')
    expect(error.status).toBe(502)
    expect(error.code).toBeUndefined()
    expect(error.body).toBeUndefined()
    expect(error.message).toBe('Novu API error 502: <html>Bad Gateway</html>')
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'trigger',
      error: { name: 'NovuHttp502' },
    })
  })

  it('says so when an error response has no body', async () => {
    mockFetch.mockResolvedValue(new Response('', { status: 503 }))

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as Error).message).toBe('Novu API error 503: no response body')
  })

  it('joins validation messages from an array body', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(400, {
        statusCode: 400,
        message: ['to should not be empty', 'name must be a string'],
        error: 'Bad Request',
      }),
    )

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as Error).message).toBe(
      'Novu API error 400 (Bad Request): to should not be empty; name must be a string',
    )
  })

  it('reads field messages from the newer errors map', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(422, {
        statusCode: 422,
        message: 'Validation Error',
        errors: { to: { messages: ['to is required'], value: null }, extra: 'ignored' },
      }),
    )

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as NovuApiError).body?.messages).toEqual([
      'Validation Error',
      'to: to is required',
    ])
    expect((error as NovuApiError).code).toBeUndefined()
  })

  it('reads a nested message object', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(409, { statusCode: 409, message: { message: 'Duplicate transactionId' } }),
    )

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as Error).message).toBe('Novu API error 409: Duplicate transactionId')
  })

  it('exposes Retry-After seconds on a 429', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(
        429,
        { statusCode: 429, message: 'ThrottlerException: Too Many Requests' },
        { 'Retry-After': '30' },
      ),
    )

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as NovuApiError).retryAfter).toBe(30)
  })

  it('reads Retry-After given as an HTTP date', async () => {
    const at = new Date(Date.now() + 5_000).toUTCString()
    mockFetch.mockResolvedValue(jsonResponse(429, {}, { 'Retry-After': at }))

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    const retryAfter = (error as NovuApiError).retryAfter
    expect(retryAfter).toBeGreaterThanOrEqual(3)
    expect(retryAfter).toBeLessThanOrEqual(6)
  })

  it('ignores an unreadable Retry-After', async () => {
    mockFetch.mockResolvedValue(jsonResponse(429, {}, { 'Retry-After': 'soon' }))

    const error = await rejectionOf(createProvider().trigger({ workflowId: 'w', to: 'u' }))

    expect((error as NovuApiError).retryAfter).toBeUndefined()
  })

  it('rethrows a network failure unchanged after reporting it', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValue(failure)

    await expect(createProvider().trigger({ workflowId: 'w', to: 'u' })).rejects.toBe(failure)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'trigger',
      error: { name: 'NovuNetworkError' },
    })
  })

  it('throws NovuTimeoutError when Novu does not answer within timeoutMs', async () => {
    vi.useFakeTimers()
    hangUntilAborted()

    const pending = rejectionOf(
      createProvider({ timeoutMs: 250 }).trigger({ workflowId: 'w', to: 'u' }),
    )
    await vi.advanceTimersByTimeAsync(250)
    const error = await pending

    expect(error).toBeInstanceOf(NovuTimeoutError)
    expect((error as NovuTimeoutError).timeoutMs).toBe(250)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'trigger',
      error: { name: 'NovuTimeout' },
    })
  })

  it('falls back to the 10 s default for a non-positive timeoutMs', async () => {
    vi.useFakeTimers()
    hangUntilAborted()

    let settled = false
    const pending = rejectionOf(
      createProvider({ timeoutMs: 0 }).trigger({ workflowId: 'w', to: 'u' }),
    ).finally(() => {
      settled = true
    })
    await vi.advanceTimersByTimeAsync(9_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const error = await pending

    expect((error as NovuTimeoutError).timeoutMs).toBe(10_000)
  })
})

describe('bulkTrigger', () => {
  it('posts every trigger in one request and returns results in order', async () => {
    mockFetch.mockResolvedValue(
      jsonResponse(201, {
        data: [
          { acknowledged: true, status: 'processed', transactionId: 'a' },
          { acknowledged: true, status: 'trigger_not_active', transactionId: 'b' },
        ],
      }),
    )

    const results = await createProvider().bulkTrigger([
      { workflowId: 'welcome', to: 'user-1', payload: { n: 1 } },
      { workflowId: 'digest', to: ['user-2', 'user-3'] },
    ])

    expect(results).toEqual([
      { acknowledged: true, status: 'processed', transactionId: 'a', errors: [] },
      { acknowledged: true, status: 'trigger_not_active', transactionId: 'b', errors: [] },
    ])
    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/events/trigger/bulk')
    expect(request.method).toBe('POST')
    expect(request.body).toEqual({
      events: [
        { name: 'welcome', to: 'user-1', payload: { n: 1 } },
        { name: 'digest', to: ['user-2', 'user-3'], payload: {} },
      ],
    })
    // The unprocessed entry is returned, not thrown, but still reported.
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'bulkTrigger',
      error: { name: 'NovuTriggerNotProcessed' },
      detail: 'trigger_not_active',
    })
  })

  it('rejects an empty batch before calling Novu', async () => {
    await expect(createProvider().bulkTrigger([])).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it(`rejects more than ${NOVU_MAX_BULK_TRIGGERS} triggers before calling Novu`, async () => {
    const requests = Array.from({ length: NOVU_MAX_BULK_TRIGGERS + 1 }, (_, i) => ({
      workflowId: 'w',
      to: `user-${i}`,
    }))

    await expect(createProvider().bulkTrigger(requests)).rejects.toThrow(
      'bulkTrigger accepts at most 100 triggers per call (got 101); split them into batches',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('validates every trigger before calling Novu', async () => {
    await expect(
      createProvider().bulkTrigger([
        { workflowId: 'w', to: 'u' },
        { workflowId: 'w', to: [] },
      ]),
    ).rejects.toThrow('to must be')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('refuses a response without one result per trigger', async () => {
    mockFetch.mockResolvedValue(jsonResponse(201, { data: [] }))

    const error = await rejectionOf(createProvider().bulkTrigger([{ workflowId: 'w', to: 'u' }]))

    expect(error).toBeInstanceOf(NovuResponseError)
    expect((error as NovuResponseError).status).toBe(201)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'bulkTrigger',
      error: { name: 'NovuUnexpectedResponse' },
    })
  })

  it('reports a vendor error under bulkTrigger', async () => {
    mockFetch.mockResolvedValue(jsonResponse(500, { statusCode: 500, message: 'Internal' }))

    await expect(
      createProvider().bulkTrigger([{ workflowId: 'w', to: 'u' }]),
    ).rejects.toBeInstanceOf(NovuApiError)
    expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
      bond: 'notifications-novu',
      operation: 'bulkTrigger',
      error: { name: 'NovuHttp500' },
    })
  })
})

describe('cancelTrigger', () => {
  it('deletes the trigger by URL-encoded transaction ID', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: true }))

    await expect(createProvider().cancelTrigger('tx/1 2')).resolves.toBe(true)

    const request = requestAt()
    expect(request.url).toBe('https://api.novu.co/v1/events/trigger/tx%2F1%202')
    expect(request.method).toBe('DELETE')
    expect(request.body).toBeUndefined()
    expect(request.headers.get('content-type')).toBeNull()
  })

  it('returns false when nothing was cancelled', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, { data: false }))

    await expect(createProvider().cancelTrigger('tx-1')).resolves.toBe(false)
  })

  it('requires a transaction ID', async () => {
    await expect(createProvider().cancelTrigger(' ')).rejects.toThrow(
      'transactionId must be a non-empty string',
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('base URL and lazy configuration', () => {
  it('uses Novu Cloud US by default', async () => {
    const { NOVU_DEFAULT_BASE_URL } = await import('../index.js')
    expect(NOVU_DEFAULT_BASE_URL).toBe('https://api.novu.co')
  })

  it('honors NOVU_BASE_URL (EU region) and drops a trailing slash', async () => {
    process.env.NOVU_BASE_URL = 'https://eu.api.novu.co/'
    mockFetch.mockResolvedValue(processedTrigger())

    await createProvider().trigger({ workflowId: 'w', to: 'u' })

    expect(requestAt().url).toBe('https://eu.api.novu.co/v1/events/trigger')
  })

  it('accepts a base URL that already ends in /v1', async () => {
    process.env.NOVU_BASE_URL = 'https://novu.internal.example.com/v1/'
    mockFetch.mockResolvedValue(processedTrigger())

    await createProvider().trigger({ workflowId: 'w', to: 'u' })

    expect(requestAt().url).toBe('https://novu.internal.example.com/v1/events/trigger')
  })

  it('prefers config.baseUrl and config.apiKey over the environment', async () => {
    process.env.NOVU_BASE_URL = 'https://eu.api.novu.co'
    mockFetch.mockResolvedValue(processedTrigger())

    await createProvider({ baseUrl: 'http://localhost:3000', apiKey: 'config-key' }).trigger({
      workflowId: 'w',
      to: 'u',
    })

    const request = requestAt()
    expect(request.url).toBe('http://localhost:3000/v1/events/trigger')
    expect(request.headers.get('authorization')).toBe('ApiKey config-key')
  })

  it('reads the environment on each call, not when the provider is created', async () => {
    delete process.env.NOVU_API_KEY
    const created = createProvider()
    process.env.NOVU_API_KEY = 'late-key'
    process.env.NOVU_BASE_URL = 'https://eu.api.novu.co'
    mockFetch.mockResolvedValue(processedTrigger())

    await created.trigger({ workflowId: 'w', to: 'u' })

    const request = requestAt()
    expect(request.url).toBe('https://eu.api.novu.co/v1/events/trigger')
    expect(request.headers.get('authorization')).toBe('ApiKey late-key')
  })

  it('lets the exported provider pick up env set after import', async () => {
    process.env.NOVU_WORKFLOW_ID = 'late-flow'
    process.env.NOVU_SUBSCRIBER_ID = 'late-subscriber'
    mockFetch.mockResolvedValue(processedTrigger())

    const result = await provider.send({ subject: 'S', body: 'B' })

    expect(result.success).toBe(true)
    expect(requestAt().body).toMatchObject({ name: 'late-flow', to: 'late-subscriber' })
  })
})

describe('secret definitions', () => {
  it('registers every Novu secret in @molecule/api-secrets on import', async () => {
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    await import('../index.js')

    expect(getSecretDefinition('NOVU_API_KEY')).toMatchObject({ required: true })
    for (const key of ['NOVU_BASE_URL', 'NOVU_WORKFLOW_ID', 'NOVU_SUBSCRIBER_ID']) {
      expect(getSecretDefinition(key)).toMatchObject({ required: false })
    }
  })

  it('follows the "<Label> — <instructions>" formula with a help URL and example', async () => {
    const { notificationsNovuSecretDefinitions } = await import('../index.js')

    expect(notificationsNovuSecretDefinitions.map((d) => d.key)).toEqual([
      'NOVU_API_KEY',
      'NOVU_BASE_URL',
      'NOVU_WORKFLOW_ID',
      'NOVU_SUBSCRIBER_ID',
    ])
    for (const definition of notificationsNovuSecretDefinitions) {
      expect(definition.description).toMatch(/^Novu [^—]+ — \S/)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
      expect(definition.example).toBeTruthy()
    }
  })
})
