import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Analytics from '@molecule/api-analytics'
import { trackBondFailure } from '@molecule/api-analytics'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  analyticsSegmentSecretDefinitions,
  createProvider,
  provider,
  SEGMENT_DEFAULT_BASE_URL,
  SEGMENT_LIBRARY_NAME,
  SEGMENT_MAX_BATCH_BYTES,
  SEGMENT_MAX_MESSAGE_BYTES,
  SegmentApiError,
} from '../index.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof Analytics>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<typeof fetch>()
const mockTrackBondFailure = vi.mocked(trackBondFailure)

const AUTH = 'Basic d2tfdGVzdDo=' // base64('wk_test:')
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const ok = (): Response => new Response('{"success":true}', { status: 200 })

const fail = (status: number, body = '', headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers })

interface SentCall {
  url: string
  init: RequestInit
  headers: Record<string, string>
  body: Record<string, unknown>
}

const sent = (index = 0): SentCall => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const init = call[1] ?? {}
  return {
    url: String(call[0]),
    init,
    headers: { ...(init.headers as Record<string, string>) },
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
  }
}

/** A provider that fails fast: no retry waits. */
const fastProvider = (): ReturnType<typeof createProvider> => createProvider({ retryBaseMs: 0 })

beforeEach(() => {
  vi.resetAllMocks()
  mockFetch.mockImplementation(async () => ok())
  vi.stubGlobal('fetch', mockFetch)
  vi.stubEnv('SEGMENT_WRITE_KEY', 'wk_test')
  vi.stubEnv('SEGMENT_BASE_URL', '')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('identify', () => {
  it('posts to /identify with basic auth, the user id and traits incl. email and name', async () => {
    await createProvider().identify({
      userId: 'u_1',
      email: 'ada@example.com',
      name: 'Ada',
      traits: { plan: 'pro', email: 'old@example.com' },
    })

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const call = sent()
    expect(call.url).toBe('https://api.segment.io/v1/identify')
    expect(call.init.method).toBe('POST')
    expect(call.init.redirect).toBe('error')
    expect(call.headers).toEqual({ Authorization: AUTH, 'Content-Type': 'application/json' })
    expect(call.body).toEqual({
      type: 'identify',
      userId: 'u_1',
      traits: { plan: 'pro', email: 'ada@example.com', name: 'Ada' },
      timestamp: expect.stringMatching(ISO),
      sentAt: expect.stringMatching(ISO),
      messageId: expect.stringMatching(UUID),
      context: { library: { name: SEGMENT_LIBRARY_NAME } },
    })
  })

  it('sends the pre-login anonymousId so Segment merges the history', async () => {
    await createProvider().identify({ userId: 'u_1' }, { anonymousId: 'anon_1' })
    expect(sent().body).toMatchObject({ userId: 'u_1', anonymousId: 'anon_1', traits: {} })
  })

  it('keeps a trait when email / name are not given', async () => {
    await createProvider().identify({ userId: 'u_1', traits: { name: 'From traits' } })
    expect(sent().body.traits).toEqual({ name: 'From traits' })
  })
})

describe('track', () => {
  it('posts to /track with the event name, properties, ids and the event timestamp', async () => {
    const at = new Date('2026-12-01T10:00:00.000Z')
    await createProvider().track({
      name: 'Order Completed',
      userId: 'u_1',
      anonymousId: 'anon_1',
      properties: { total: 42, items: ['a'] },
      timestamp: at,
    })

    const call = sent()
    expect(call.url).toBe('https://api.segment.io/v1/track')
    expect(call.body).toEqual({
      type: 'track',
      event: 'Order Completed',
      userId: 'u_1',
      anonymousId: 'anon_1',
      properties: { total: 42, items: ['a'] },
      timestamp: '2026-12-01T10:00:00.000Z',
      sentAt: expect.stringMatching(ISO),
      messageId: expect.stringMatching(UUID),
      context: { library: { name: SEGMENT_LIBRARY_NAME } },
    })
  })

  it('falls back to anonymousId "anonymous" when the call has no identity', async () => {
    await createProvider().track({ name: 'cron.completed' })
    const { body } = sent()
    expect(body.anonymousId).toBe('anonymous')
    expect(body).not.toHaveProperty('userId')
    expect(body.properties).toEqual({})
  })

  it('treats empty-string ids as missing', async () => {
    await createProvider().track({ name: 'x', userId: '', anonymousId: '' })
    expect(sent().body).toMatchObject({ anonymousId: 'anonymous' })
    expect(sent().body).not.toHaveProperty('userId')
  })

  it('rejects an empty event name before any request', async () => {
    await expect(createProvider().track({ name: '' })).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects an invalid timestamp before any request', async () => {
    await expect(
      createProvider().track({ name: 'x', userId: 'u', timestamp: new Date('nope') }),
    ).rejects.toThrow(/invalid Date/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a property that cannot be serialized', async () => {
    await expect(
      createProvider().track({ name: 'x', userId: 'u', properties: { big: BigInt(1) } }),
    ).rejects.toThrow(/not JSON-serializable/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a message over 32 KB before any request', async () => {
    const error = await createProvider()
      .track({
        name: 'Huge',
        userId: 'u',
        properties: { blob: 'x'.repeat(SEGMENT_MAX_MESSAGE_BYTES) },
      })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(RangeError)
    expect(String(error)).toContain('track "Huge"')
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('accepts a message just under 32 KB', async () => {
    await createProvider().track({
      name: 'Big',
      userId: 'u',
      properties: { blob: 'x'.repeat(SEGMENT_MAX_MESSAGE_BYTES - 1024) },
    })
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})

describe('page', () => {
  it('posts to /page with name and category on top and url/path/referrer in properties', async () => {
    await createProvider().page({
      userId: 'u_1',
      name: 'Pricing',
      category: 'Marketing',
      url: 'https://example.com/pricing',
      path: '/pricing',
      referrer: 'https://google.com',
      properties: { path: '/stale', variant: 'b' },
    })

    const call = sent()
    expect(call.url).toBe('https://api.segment.io/v1/page')
    expect(call.body).toMatchObject({
      type: 'page',
      userId: 'u_1',
      name: 'Pricing',
      category: 'Marketing',
      properties: {
        name: 'Pricing',
        url: 'https://example.com/pricing',
        path: '/pricing',
        referrer: 'https://google.com',
        variant: 'b',
      },
    })
  })

  it('omits unset page fields and falls back to the anonymous identity', async () => {
    await createProvider().page({ path: '/home' })
    const { body } = sent()
    expect(body).not.toHaveProperty('name')
    expect(body).not.toHaveProperty('category')
    expect(body.properties).toEqual({ path: '/home' })
    expect(body.anonymousId).toBe('anonymous')
  })

  it('keeps a custom url/path property when the page field is not given', async () => {
    await createProvider().page({
      userId: 'u',
      properties: { url: 'https://x.test/a', path: '/a' },
    })
    expect(sent().body.properties).toEqual({ url: 'https://x.test/a', path: '/a' })
  })

  it('keeps an anonymousId when only that is given', async () => {
    await createProvider().page({ anonymousId: 'anon_2', path: '/' })
    expect(sent().body).toMatchObject({ anonymousId: 'anon_2' })
    expect(sent().body).not.toHaveProperty('userId')
  })
})

describe('group', () => {
  it('posts to /group with the group id, traits and the given user', async () => {
    await createProvider().group('org_7', { name: 'Acme' }, { userId: 'u_1' })
    const call = sent()
    expect(call.url).toBe('https://api.segment.io/v1/group')
    expect(call.body).toMatchObject({
      type: 'group',
      groupId: 'org_7',
      traits: { name: 'Acme' },
      userId: 'u_1',
    })
    expect(call.body).not.toHaveProperty('anonymousId')
  })

  it('sends empty traits and the anonymous identity without a user (core group())', async () => {
    await createProvider().group('org_7')
    expect(sent().body).toMatchObject({ groupId: 'org_7', traits: {}, anonymousId: 'anonymous' })
  })

  it('rejects an empty group id before any request', async () => {
    await expect(createProvider().group('')).rejects.toThrow(TypeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })
})

describe('batch', () => {
  it('posts every call to /batch in one request', async () => {
    await createProvider().batch([
      { type: 'identify', user: { userId: 'u_1', email: 'a@b.c' }, anonymousId: 'anon_1' },
      { type: 'track', event: { name: 'Seat Added', userId: 'u_1' } },
      { type: 'page', pageView: { userId: 'u_1', path: '/billing' } },
      { type: 'group', groupId: 'org_1', identity: { anonymousId: 'anon_1' } },
    ])

    expect(mockFetch).toHaveBeenCalledTimes(1)
    const call = sent()
    expect(call.url).toBe('https://api.segment.io/v1/batch')
    expect(call.headers.Authorization).toBe(AUTH)
    expect(call.body.sentAt).toMatch(ISO)
    const batch = call.body.batch as Array<Record<string, unknown>>
    expect(batch.map((m) => m.type)).toEqual(['identify', 'track', 'page', 'group'])
    expect(batch[0]).toMatchObject({
      userId: 'u_1',
      anonymousId: 'anon_1',
      traits: { email: 'a@b.c' },
    })
    expect(batch[1]).toMatchObject({ event: 'Seat Added', userId: 'u_1' })
    expect(batch[2]).toMatchObject({ properties: { path: '/billing' } })
    expect(batch[3]).toMatchObject({ groupId: 'org_1', anonymousId: 'anon_1' })
    expect(new Set(batch.map((m) => m.messageId)).size).toBe(4)
    for (const message of batch) expect(message).not.toHaveProperty('sentAt')
  })

  it('sends nothing for an empty list', async () => {
    await createProvider().batch([])
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a batch over 500 KB before any request', async () => {
    const blob = 'x'.repeat(20 * 1024)
    const items = Array.from(
      { length: Math.ceil(SEGMENT_MAX_BATCH_BYTES / blob.length) + 1 },
      () => ({
        type: 'track' as const,
        event: { name: 'Bulk', userId: 'u', properties: { blob } },
      }),
    )
    await expect(createProvider().batch(items)).rejects.toThrow(/Split it into smaller batches/)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('rejects a batch holding one message over 32 KB', async () => {
    await expect(
      createProvider().batch([
        { type: 'group', groupId: 'g', traits: { blob: 'x'.repeat(SEGMENT_MAX_MESSAGE_BYTES) } },
      ]),
    ).rejects.toThrow(RangeError)
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reports a failed batch as operation "batch"', async () => {
    mockFetch.mockImplementation(async () => fail(400, '{"message":"Invalid JSON"}'))
    await expect(
      fastProvider().batch([{ type: 'track', event: { name: 'x', userId: 'u' } }]),
    ).rejects.toThrow(SegmentApiError)
    expect(mockTrackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ bond: 'analytics-segment', operation: 'batch' }),
    )
  })
})

describe('options', () => {
  it('merges the context option into every message but keeps the library name', async () => {
    await createProvider({
      context: { app: { name: 'my-api', version: '1.4.0' }, library: { name: 'spoofed' } },
      integrations: { All: true, Mixpanel: false },
    }).track({ name: 'x', userId: 'u' })

    expect(sent().body).toMatchObject({
      context: {
        app: { name: 'my-api', version: '1.4.0' },
        library: { name: SEGMENT_LIBRARY_NAME },
      },
      integrations: { All: true, Mixpanel: false },
    })
  })

  it('omits integrations when not configured', async () => {
    await createProvider().track({ name: 'x', userId: 'u' })
    expect(sent().body).not.toHaveProperty('integrations')
  })

  it('uses SEGMENT_BASE_URL (trailing slash trimmed), read on every call', async () => {
    const segment = createProvider()
    vi.stubEnv('SEGMENT_BASE_URL', 'https://events.eu1.segmentapis.com/v1/')
    await segment.track({ name: 'x', userId: 'u' })
    expect(sent().url).toBe('https://events.eu1.segmentapis.com/v1/track')
  })

  it('prefers the baseUrl option over SEGMENT_BASE_URL', async () => {
    vi.stubEnv('SEGMENT_BASE_URL', 'https://env.example.com/v1')
    await createProvider({ baseUrl: 'http://localhost:9999/v1' }).page({ userId: 'u' })
    expect(sent().url).toBe('http://localhost:9999/v1/page')
  })

  it('exports the default base URL', () => {
    expect(SEGMENT_DEFAULT_BASE_URL).toBe('https://api.segment.io/v1')
  })

  it('prefers the writeKey option over SEGMENT_WRITE_KEY', async () => {
    await createProvider({ writeKey: 'opt_key' }).track({ name: 'x', userId: 'u' })
    expect(sent().headers.Authorization).toBe('Basic b3B0X2tleTo=')
  })

  it('reads SEGMENT_WRITE_KEY on every call, not at creation', async () => {
    vi.stubEnv('SEGMENT_WRITE_KEY', '')
    const segment = createProvider()
    vi.stubEnv('SEGMENT_WRITE_KEY', 'wk_test')
    await segment.track({ name: 'x', userId: 'u' })
    expect(sent().headers.Authorization).toBe(AUTH)
  })

  it('sends a timeout signal by default and none with timeoutMs 0', async () => {
    await createProvider().track({ name: 'x', userId: 'u' })
    expect(sent(0).init.signal).toBeInstanceOf(AbortSignal)
    await createProvider({ timeoutMs: 0 }).track({ name: 'x', userId: 'u' })
    expect(sent(1).init.signal).toBeUndefined()
  })
})

describe('missing configuration', () => {
  it('rejects with a config.notConfigured error naming SEGMENT_WRITE_KEY and sends nothing', async () => {
    vi.stubEnv('SEGMENT_WRITE_KEY', '')
    const error = await createProvider()
      .track({ name: 'x', userId: 'u' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(error)).toContain('SEGMENT_WRITE_KEY')
    expect(String(error)).toContain('https://segment.com/docs/connections/find-writekey/')
    expect(mockFetch).not.toHaveBeenCalled()
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })
})

describe('vendor errors', () => {
  it('throws SegmentApiError on a 401, without retrying, and reports the failure', async () => {
    mockFetch.mockImplementation(async () =>
      fail(401, '{"message":"Invalid write key","code":"unauthorized"}', {
        'content-type': 'application/json',
      }),
    )
    const error = await fastProvider()
      .track({ name: 'x', userId: 'u' })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(SegmentApiError)
    expect(error).toMatchObject({
      name: 'SegmentApiError',
      status: 401,
      code: 'unauthorized',
      body: { message: 'Invalid write key', code: 'unauthorized' },
      message: 'Segment API error 401 (unauthorized): Invalid write key',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-segment',
      operation: 'track',
      error: { name: 'SegmentHttp401' },
      detail: 'unauthorized',
    })
  })

  it('does not retry a 400 and reads an "error" field as the message', async () => {
    mockFetch.mockImplementation(async () => fail(400, '{"error":"Payload too large"}'))
    await expect(fastProvider().identify({ userId: 'u' })).rejects.toThrow(
      'Segment API error 400: Payload too large',
    )
    expect(mockFetch).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-segment',
      operation: 'identify',
      error: { name: 'SegmentHttp400' },
    })
  })

  it('uses the raw text when the error body is not JSON', async () => {
    mockFetch.mockImplementation(async () => fail(502, '<html>Bad Gateway</html>'))
    const error = await createProvider({ maxRetries: 0 })
      .page({ userId: 'u' })
      .catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
    expect(String(error)).toContain('<html>Bad Gateway</html>')
  })

  it('says "no response body" for an empty error body', async () => {
    mockFetch.mockImplementation(async () => fail(404))
    await expect(fastProvider().track({ name: 'x', userId: 'u' })).rejects.toThrow(
      'Segment API error 404: no response body',
    )
  })

  it('retries a 5xx up to maxRetries, then throws and reports once', async () => {
    mockFetch.mockImplementation(async () => fail(500, '{"message":"boom"}'))
    await expect(fastProvider().track({ name: 'x', userId: 'u' })).rejects.toThrow(SegmentApiError)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-segment',
      operation: 'track',
      error: { name: 'SegmentHttp500' },
    })
  })

  it('honors maxRetries 0', async () => {
    mockFetch.mockImplementation(async () => fail(503))
    await expect(
      createProvider({ maxRetries: 0 }).track({ name: 'x', userId: 'u' }),
    ).rejects.toThrow(SegmentApiError)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('does not retry a 501', async () => {
    mockFetch.mockImplementation(async () => fail(501))
    await expect(fastProvider().track({ name: 'x', userId: 'u' })).rejects.toThrow(SegmentApiError)
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  it('resolves when a retry succeeds, resending the same messageId', async () => {
    mockFetch.mockImplementationOnce(async () => fail(503)).mockImplementationOnce(async () => ok())
    await fastProvider().track({ name: 'x', userId: 'u' })
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(sent(1).body.messageId).toBe(sent(0).body.messageId)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })

  it('waits for Retry-After on a 429 before retrying', async () => {
    vi.useFakeTimers()
    mockFetch
      .mockImplementationOnce(async () => fail(429, '', { 'retry-after': '3' }))
      .mockImplementationOnce(async () => ok())

    const pending = createProvider().track({ name: 'x', userId: 'u' })
    await vi.advanceTimersByTimeAsync(2_999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('caps a long Retry-After at maxRetryDelayMs', async () => {
    vi.useFakeTimers()
    mockFetch
      .mockImplementationOnce(async () => fail(429, '', { 'retry-after': '120' }))
      .mockImplementationOnce(async () => ok())

    const pending = createProvider({ maxRetryDelayMs: 1_000 }).track({ name: 'x', userId: 'u' })
    await vi.advanceTimersByTimeAsync(999)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  it('backs off exponentially from retryBaseMs', async () => {
    vi.useFakeTimers()
    mockFetch.mockImplementation(async () => fail(500))
    const pending = createProvider({ retryBaseMs: 100 })
      .track({ name: 'x', userId: 'u' })
      .catch((caught: unknown) => caught)

    await vi.advanceTimersByTimeAsync(99)
    expect(mockFetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(199)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(await pending).toBeInstanceOf(SegmentApiError)
  })
})

describe('network failures', () => {
  it('retries, then rethrows the fetch error and reports it', async () => {
    const networkError = new TypeError('fetch failed')
    mockFetch.mockImplementation(async () => {
      throw networkError
    })
    await expect(fastProvider().group('org_1', {}, { userId: 'u' })).rejects.toBe(networkError)
    expect(mockFetch).toHaveBeenCalledTimes(3)
    expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
    expect(mockTrackBondFailure).toHaveBeenCalledWith({
      bond: 'analytics-segment',
      operation: 'group',
      error: { name: 'SegmentNetworkError' },
      detail: 'TypeError',
    })
  })

  it('reports a thrown non-Error value by its type', async () => {
    mockFetch.mockImplementation(async () => {
      throw 'socket hang up'
    })
    await expect(createProvider({ maxRetries: 0 }).track({ name: 'x', userId: 'u' })).rejects.toBe(
      'socket hang up',
    )
    expect(mockTrackBondFailure).toHaveBeenCalledWith(
      expect.objectContaining({ error: { name: 'SegmentNetworkError' }, detail: 'string' }),
    )
  })

  it('never reports the failure of a bond.failure event (no feedback loop)', async () => {
    mockFetch.mockImplementation(async () => fail(500))
    await expect(
      fastProvider().track({ name: 'bond.failure', properties: { bond: 'emails-resend' } }),
    ).rejects.toThrow(SegmentApiError)
    expect(mockTrackBondFailure).not.toHaveBeenCalled()
  })
})

describe('provider export and secrets', () => {
  it('exports a default provider with the full Segment surface', () => {
    expect(typeof provider.identify).toBe('function')
    expect(typeof provider.track).toBe('function')
    expect(typeof provider.page).toBe('function')
    expect(typeof provider.group).toBe('function')
    expect(typeof provider.batch).toBe('function')
  })

  it('the default provider reads env on each call', async () => {
    vi.stubEnv('SEGMENT_BASE_URL', 'https://proxy.example.com/v1')
    await provider.track({ name: 'x', userId: 'u' })
    expect(sent().url).toBe('https://proxy.example.com/v1/track')
    expect(sent().headers.Authorization).toBe(AUTH)
  })

  it('registers its secret definitions', () => {
    expect(analyticsSegmentSecretDefinitions.map((d) => d.key)).toEqual([
      'SEGMENT_WRITE_KEY',
      'SEGMENT_BASE_URL',
    ])
    expect(getSecretDefinition('SEGMENT_WRITE_KEY')).toMatchObject({ required: true })
    expect(getSecretDefinition('SEGMENT_BASE_URL')).toMatchObject({
      required: false,
      default: SEGMENT_DEFAULT_BASE_URL,
    })
  })
})
