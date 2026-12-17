import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AnalyticsModule from '@molecule/api-analytics'
import type * as BondModule from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'
import type { SMSProvider } from '@molecule/api-sms'

import {
  createProvider,
  smsTelnyxSecretDefinitions,
  TELNYX_DEFAULT_BASE_URL,
  TELNYX_DEFAULT_TIMEOUT_MS,
  TelnyxApiError,
} from '../index.js'

const { mockTrackBondFailure, mockLogger } = vi.hoisted(() => ({
  mockTrackBondFailure: vi.fn(),
  mockLogger: {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<typeof AnalyticsModule>()),
  trackBondFailure: mockTrackBondFailure,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<typeof BondModule>()),
  getLogger: () => mockLogger,
}))

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const mockFetch = vi.fn<typeof fetch>()

/**
 * Builds a JSON `Response`.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/**
 * Builds a Telnyx message record as `POST /v2/messages` returns it.
 * @param overrides - Fields to replace.
 * @returns The record.
 */
const messageRecord = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  record_type: 'message',
  direction: 'outbound',
  id: '40385f64-5717-4562-b3fc-2c963f66afa6',
  type: 'SMS',
  messaging_profile_id: null,
  from: { phone_number: '+15550001111', carrier: 'Telnyx', line_type: 'Wireless' },
  to: [
    {
      phone_number: '+15552223333',
      status: 'queued',
      carrier: 'T-Mobile USA',
      line_type: 'Wireless',
    },
  ],
  text: 'Hello!',
  errors: [],
  sent_at: null,
  completed_at: null,
  ...overrides,
})

/**
 * Queues one successful message response.
 * @param overrides - Record fields to replace.
 */
const respondWithMessage = (overrides: Record<string, unknown> = {}): void => {
  mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: messageRecord(overrides) }))
}

/**
 * Returns the URL and init of a recorded fetch call.
 * @param index - The call index.
 * @returns The URL string and request init.
 */
const fetchCall = (index = 0): { url: string; init: RequestInit } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  return { url: String(call[0]), init: call[1] ?? {} }
}

/**
 * Returns the parsed JSON body of a recorded fetch call.
 * @param index - The call index.
 * @returns The parsed body.
 */
const sentBody = (index = 0): Record<string, unknown> => {
  const { init } = fetchCall(index)
  return JSON.parse(String(init.body)) as Record<string, unknown>
}

/**
 * Returns the headers of a recorded fetch call.
 * @param index - The call index.
 * @returns The header record.
 */
const sentHeaders = (index = 0): Record<string, string> =>
  fetchCall(index).init.headers as Record<string, string>

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('@molecule/api-sms-telnyx provider', () => {
  let provider: ReturnType<typeof createProvider>

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    vi.stubEnv('TELNYX_API_KEY', 'KEYtest123')
    vi.stubEnv('TELNYX_FROM_NUMBER', '+15550001111')
    vi.stubEnv('TELNYX_MESSAGING_PROFILE_ID', undefined)
    vi.stubEnv('TELNYX_PUBLIC_KEY', undefined)
    vi.stubEnv('TELNYX_BASE_URL', undefined)
    provider = createProvider()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  describe('createProvider', () => {
    it('exposes the full core SMSProvider shape', () => {
      const core: SMSProvider = provider
      expect(typeof core.send).toBe('function')
      expect(typeof core.sendBulk).toBe('function')
      expect(typeof core.getStatus).toBe('function')
    })

    it('exports the Telnyx default base URL and timeout', () => {
      expect(TELNYX_DEFAULT_BASE_URL).toBe('https://api.telnyx.com/v2')
      expect(TELNYX_DEFAULT_TIMEOUT_MS).toBe(30_000)
    })

    it('does not throw or call Telnyx when no secrets are set yet', () => {
      vi.stubEnv('TELNYX_API_KEY', undefined)
      vi.stubEnv('TELNYX_FROM_NUMBER', undefined)

      expect(() => createProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads secrets lazily on each call, so a secret set after creation is used', async () => {
      vi.stubEnv('TELNYX_API_KEY', undefined)
      const p = createProvider()
      vi.stubEnv('TELNYX_API_KEY', 'KEYlate')
      respondWithMessage()

      await p.send('+15552223333', 'Hello!')

      expect(sentHeaders().Authorization).toBe('Bearer KEYlate')
    })

    it('prefers explicit config over env vars', async () => {
      const p = createProvider({
        apiKey: 'KEYexplicit',
        defaultFrom: '+15559999999',
        baseUrl: 'https://telnyx.example.test/v2/',
      })
      vi.stubEnv('TELNYX_BASE_URL', 'https://ignored.example.test/v2')
      respondWithMessage()

      await p.send('+15552223333', 'Hello!')

      expect(fetchCall().url).toBe('https://telnyx.example.test/v2/messages')
      expect(sentHeaders().Authorization).toBe('Bearer KEYexplicit')
      expect(sentBody().from).toBe('+15559999999')
    })

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects timeoutMs=%s with a RangeError',
      (timeoutMs) => {
        expect(() => createProvider({ timeoutMs })).toThrow(RangeError)
      },
    )

    it('registers every TELNYX_* secret definition at import time', () => {
      for (const key of [
        'TELNYX_API_KEY',
        'TELNYX_FROM_NUMBER',
        'TELNYX_MESSAGING_PROFILE_ID',
        'TELNYX_PUBLIC_KEY',
        'TELNYX_BASE_URL',
      ]) {
        expect(getSecretDefinition(key)).toBeDefined()
      }
    })

    it('marks only the API key and sender number required, in the fleet description format', () => {
      const required = smsTelnyxSecretDefinitions.filter((d) => d.required).map((d) => d.key)
      expect(required).toEqual(['TELNYX_API_KEY', 'TELNYX_FROM_NUMBER'])
      for (const definition of smsTelnyxSecretDefinitions) {
        expect(definition.description).toMatch(/^Telnyx [^—]+ — \S/)
      }
    })
  })

  describe('send', () => {
    it('POSTs the message to /v2/messages with bearer auth and returns the normalized result', async () => {
      respondWithMessage()

      const result = await provider.send('+15552223333', 'Hello!')

      const { url, init } = fetchCall()
      expect(url).toBe('https://api.telnyx.com/v2/messages')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(sentHeaders()).toEqual({
        Authorization: 'Bearer KEYtest123',
        Accept: 'application/json',
        'Content-Type': 'application/json',
      })
      expect(sentBody()).toEqual({ to: '+15552223333', from: '+15550001111', text: 'Hello!' })
      expect(result).toEqual({
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        status: 'queued',
        to: '+15552223333',
      })
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('uses options.from over the default sender', async () => {
      respondWithMessage()

      await provider.send('+15552223333', 'Hello!', { from: '+15558887777' })

      expect(sentBody().from).toBe('+15558887777')
    })

    it('maps callbackUrl and the Telnyx webhook options onto the request', async () => {
      respondWithMessage()

      await provider.send('+15552223333', 'Hello!', {
        callbackUrl: 'https://api.example.com/webhooks/telnyx',
        webhookFailoverUrl: 'https://backup.example.com/webhooks/telnyx',
        useProfileWebhooks: false,
      })

      expect(sentBody()).toEqual({
        to: '+15552223333',
        from: '+15550001111',
        text: 'Hello!',
        webhook_url: 'https://api.example.com/webhooks/telnyx',
        webhook_failover_url: 'https://backup.example.com/webhooks/telnyx',
        use_profile_webhooks: false,
      })
    })

    it('sends an MMS with media_urls and subject, allowing an empty body', async () => {
      respondWithMessage({ type: 'MMS', text: null })

      await provider.send('+15552223333', '', {
        mediaUrls: ['https://example.com/receipt.png'],
        subject: 'Receipt',
      })

      expect(sentBody()).toEqual({
        to: '+15552223333',
        from: '+15550001111',
        media_urls: ['https://example.com/receipt.png'],
        subject: 'Receipt',
      })
    })

    it('schedules through /v2/messages/schedule with send_at when scheduledAt is set', async () => {
      respondWithMessage({ to: [{ phone_number: '+15552223333', status: 'scheduled' }] })
      const scheduledAt = new Date('2026-12-18T12:00:00.000Z')

      const result = await provider.send('+15552223333', 'Later', { scheduledAt })

      expect(fetchCall().url).toBe('https://api.telnyx.com/v2/messages/schedule')
      expect(sentBody().send_at).toBe('2026-12-18T12:00:00.000Z')
      expect(result.status).toBe('queued')
    })

    it('rejects an invalid scheduledAt Date before calling Telnyx', async () => {
      await expect(
        provider.send('+15552223333', 'Later', { scheduledAt: new Date('not a date') }),
      ).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an empty body without media before calling Telnyx', async () => {
      await expect(provider.send('+15552223333', '')).rejects.toThrow('non-empty message body')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('rejects an empty recipient before calling Telnyx', async () => {
      await expect(provider.send('  ', 'Hello!')).rejects.toThrow('recipient phone number')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('sends through the messaging profile number pool when no from number is set', async () => {
      vi.stubEnv('TELNYX_FROM_NUMBER', undefined)
      vi.stubEnv('TELNYX_MESSAGING_PROFILE_ID', 'profile-123')
      respondWithMessage()

      await provider.send('+15552223333', 'Hello!')

      expect(sentBody()).toEqual({
        to: '+15552223333',
        messaging_profile_id: 'profile-123',
        text: 'Hello!',
      })
    })

    it('does not send the env messaging profile alongside a phone-number sender', async () => {
      vi.stubEnv('TELNYX_MESSAGING_PROFILE_ID', 'profile-123')
      respondWithMessage()

      await provider.send('+15552223333', 'Hello!')

      expect(sentBody()).not.toHaveProperty('messaging_profile_id')
    })

    it('sends the messaging profile with an alphanumeric sender ID', async () => {
      vi.stubEnv('TELNYX_MESSAGING_PROFILE_ID', 'profile-123')
      respondWithMessage()

      await provider.send('+447700900123', 'Hello!', { from: 'Acme' })

      expect(sentBody()).toMatchObject({ from: 'Acme', messaging_profile_id: 'profile-123' })
    })

    it('always sends an explicitly passed options.messagingProfileId', async () => {
      respondWithMessage()

      await provider.send('+15552223333', 'Hello!', { messagingProfileId: 'profile-explicit' })

      expect(sentBody()).toMatchObject({
        from: '+15550001111',
        messaging_profile_id: 'profile-explicit',
      })
    })

    it('throws the tagged config error naming TELNYX_API_KEY when the key is missing', async () => {
      vi.stubEnv('TELNYX_API_KEY', undefined)

      const error = await provider.send('+15552223333', 'Hello!').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('TELNYX_API_KEY')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('throws the tagged config error naming TELNYX_FROM_NUMBER when no sender is configured', async () => {
      vi.stubEnv('TELNYX_FROM_NUMBER', undefined)

      await expect(provider.send('+15552223333', 'Hello!')).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining('TELNYX_FROM_NUMBER'),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('honors a TELNYX_BASE_URL override, trimming trailing slashes', async () => {
      vi.stubEnv('TELNYX_BASE_URL', 'http://localhost:4010/v2//')
      respondWithMessage()

      await provider.send('+15552223333', 'Hello!')

      expect(fetchCall().url).toBe('http://localhost:4010/v2/messages')
    })

    it.each([
      ['scheduled', 'queued'],
      ['queued', 'queued'],
      ['sending', 'sent'],
      ['sent', 'sent'],
      ['delivery_unconfirmed', 'sent'],
      ['delivered', 'delivered'],
      ['sending_failed', 'failed'],
      ['delivery_failed', 'failed'],
      ['expired', 'failed'],
      ['something_new', 'queued'],
    ])('normalizes Telnyx status "%s" to "%s"', async (telnyxStatus, expected) => {
      respondWithMessage({ to: [{ phone_number: '+15552223333', status: telnyxStatus }] })

      const result = await provider.send('+15552223333', 'Hello!')

      expect(result.status).toBe(expected)
    })

    it('falls back to the requested recipient when the response lists none', async () => {
      respondWithMessage({ to: [] })

      const result = await provider.send('+15552223333', 'Hello!')

      expect(result).toEqual({
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        status: 'queued',
        to: '+15552223333',
      })
    })

    it('throws TelnyxApiError on a 4xx and reports it to trackBondFailure without the detail text', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, {
          errors: [
            {
              code: '10009',
              title: 'Authentication failed',
              detail: 'The API key looks malformed.',
            },
          ],
        }),
      )

      const error = await provider.send('+15552223333', 'Hello!').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(TelnyxApiError)
      const apiError = error as TelnyxApiError
      expect(apiError.name).toBe('TelnyxApiError')
      expect(apiError.status).toBe(401)
      expect(apiError.code).toBe('10009')
      expect(apiError.body).toEqual({
        errors: [
          {
            code: '10009',
            title: 'Authentication failed',
            detail: 'The API key looks malformed.',
          },
        ],
      })
      expect(apiError.message).toBe('Telnyx API error 401: 10009: The API key looks malformed.')
      // Deliberately untagged: the middleware must answer 500, not echo 401.
      expect(apiError).not.toHaveProperty('statusCode')
      expect(apiError).not.toHaveProperty('errorKey')
      expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-telnyx',
        operation: 'send',
        error: { name: 'TelnyxHttp401' },
        detail: 'telnyx code 10009',
      })
    })

    it('throws TelnyxApiError on a 5xx with a non-JSON body and reports it', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await provider.send('+15552223333', 'Hello!').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(TelnyxApiError)
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect((error as Error).message).toBe('Telnyx API error 502: <html>Bad gateway</html>')
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-telnyx',
        operation: 'send',
        error: { name: 'TelnyxHttp502' },
      })
    })

    it('throws TelnyxApiError when a 2xx response carries no message record', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { data: {} }))

      await expect(provider.send('+15552223333', 'Hello!')).rejects.toThrow(
        'Telnyx API error 200: the response carried no message record',
      )
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-telnyx',
        operation: 'send',
        error: { name: 'TelnyxMalformedResponse' },
      })
    })

    it('wraps a network failure, keeping the cause, and reports it to trackBondFailure', async () => {
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)

      const error = await provider.send('+15552223333', 'Hello!').catch((e: unknown) => e)

      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('Telnyx send request failed: fetch failed')
      expect((error as Error).cause).toBe(networkError)
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-telnyx',
        operation: 'send',
        error: networkError,
      })
    })

    it('aborts a request that outlives timeoutMs and reports the timeout', async () => {
      mockFetch.mockImplementationOnce(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
          }),
      )
      const p = createProvider({ timeoutMs: 5 })

      await expect(p.send('+15552223333', 'Hello!')).rejects.toThrow(
        /^Telnyx send request failed: /,
      )
      expect(mockTrackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          bond: 'sms-telnyx',
          operation: 'send',
          error: expect.objectContaining({ name: 'TimeoutError' }),
        }),
      )
    })
  })

  describe('sendBulk', () => {
    it('sends each message and aggregates the results', async () => {
      respondWithMessage({ id: 'm1', to: [{ phone_number: '+11111111111', status: 'queued' }] })
      respondWithMessage({ id: 'm2', to: [{ phone_number: '+12222222222', status: 'sent' }] })

      const result = await provider.sendBulk([
        { to: '+11111111111', message: 'A' },
        { to: '+12222222222', message: 'B' },
      ])

      expect(result).toEqual({
        results: [
          { id: 'm1', status: 'queued', to: '+11111111111' },
          { id: 'm2', status: 'sent', to: '+12222222222' },
        ],
        total: 2,
        successful: 2,
        failed: 0,
      })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('passes per-message Telnyx options through', async () => {
      respondWithMessage()

      await provider.sendBulk([
        {
          to: '+15552223333',
          message: 'Pic',
          options: { from: '+15558887777', mediaUrls: ['https://example.com/a.png'] },
        },
      ])

      expect(sentBody()).toMatchObject({
        from: '+15558887777',
        media_urls: ['https://example.com/a.png'],
      })
    })

    it('records a vendor failure as a failed result and keeps going', async () => {
      respondWithMessage({ id: 'm1' })
      mockFetch.mockResolvedValueOnce(
        jsonResponse(422, { errors: [{ code: '40310', title: 'Invalid to address' }] }),
      )
      respondWithMessage({ id: 'm3' })

      const result = await provider.sendBulk([
        { to: '+11111111111', message: 'A' },
        { to: 'bogus', message: 'B' },
        { to: '+13333333333', message: 'C' },
      ])

      expect(result.total).toBe(3)
      expect(result.successful).toBe(2)
      expect(result.failed).toBe(1)
      expect(result.results[1]).toEqual({ id: '', status: 'failed', to: 'bogus' })
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Telnyx SMS send failed for one bulk recipient',
        expect.objectContaining({ index: 1, error: expect.any(TelnyxApiError) }),
      )
    })

    it('counts a message Telnyx reports as failed', async () => {
      respondWithMessage({ to: [{ phone_number: '+15552223333', status: 'sending_failed' }] })

      const result = await provider.sendBulk([{ to: '+15552223333', message: 'A' }])

      expect(result).toMatchObject({ successful: 0, failed: 1 })
    })

    it('returns empty totals for an empty batch without calling Telnyx', async () => {
      const result = await provider.sendBulk([])

      expect(result).toEqual({ results: [], total: 0, successful: 0, failed: 0 })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rethrows a missing-secret error instead of counting every message as failed', async () => {
      vi.stubEnv('TELNYX_API_KEY', undefined)

      await expect(
        provider.sendBulk([
          { to: '+11111111111', message: 'A' },
          { to: '+12222222222', message: 'B' },
        ]),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getStatus', () => {
    it('GETs /v2/messages/{id} and maps a delivered message with deliveredAt', async () => {
      respondWithMessage({
        to: [{ phone_number: '+15552223333', status: 'delivered' }],
        completed_at: '2026-12-17T10:00:05.000+00:00',
      })

      const status = await provider.getStatus('40385f64-5717-4562-b3fc-2c963f66afa6')

      const { url, init } = fetchCall()
      expect(url).toBe('https://api.telnyx.com/v2/messages/40385f64-5717-4562-b3fc-2c963f66afa6')
      expect(init.method).toBe('GET')
      expect(init.body).toBeUndefined()
      expect(sentHeaders()).toEqual({
        Authorization: 'Bearer KEYtest123',
        Accept: 'application/json',
      })
      expect(status).toEqual({
        id: '40385f64-5717-4562-b3fc-2c963f66afa6',
        status: 'delivered',
        deliveredAt: new Date('2026-12-17T10:00:05.000Z'),
      })
    })

    it('reports Telnyx delivery errors and no deliveredAt for a failed message', async () => {
      respondWithMessage({
        id: 'm-failed',
        to: [{ phone_number: '+15552223333', status: 'delivery_failed' }],
        completed_at: '2026-12-17T10:00:05.000+00:00',
        errors: [{ code: '40300', title: 'Blocked as spam - temporary' }],
      })

      const status = await provider.getStatus('m-failed')

      expect(status).toEqual({
        id: 'm-failed',
        status: 'failed',
        error: '40300: Blocked as spam - temporary',
      })
    })

    it('omits deliveredAt and error for a queued message', async () => {
      respondWithMessage({ id: 'm-queued' })

      expect(await provider.getStatus('m-queued')).toEqual({ id: 'm-queued', status: 'queued' })
    })

    it('omits deliveredAt when completed_at is not a valid date', async () => {
      respondWithMessage({
        id: 'm-odd',
        to: [{ phone_number: '+15552223333', status: 'delivered' }],
        completed_at: 'yesterday',
      })

      expect(await provider.getStatus('m-odd')).toEqual({ id: 'm-odd', status: 'delivered' })
    })

    it('URL-encodes the message id', async () => {
      respondWithMessage({ id: 'a/b?c' })

      await provider.getStatus('a/b?c')

      expect(fetchCall().url).toBe('https://api.telnyx.com/v2/messages/a%2Fb%3Fc')
    })

    it('rejects an empty message id before calling Telnyx', async () => {
      await expect(provider.getStatus('')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws the tagged config error when the API key is missing', async () => {
      vi.stubEnv('TELNYX_API_KEY', undefined)

      await expect(provider.getStatus('m1')).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws TelnyxApiError on a 404 and reports the getStatus operation', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, {
          errors: [{ code: '10005', title: 'Resource not found', detail: 'Message not found.' }],
        }),
      )

      await expect(provider.getStatus('missing')).rejects.toMatchObject({
        name: 'TelnyxApiError',
        status: 404,
        code: '10005',
      })
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-telnyx',
        operation: 'getStatus',
        error: { name: 'TelnyxHttp404' },
        detail: 'telnyx code 10005',
      })
    })
  })
})
