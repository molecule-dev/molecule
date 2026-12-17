/**
 * Tests for the Plivo SMS provider. The global `fetch` is mocked (the bond has
 * no SDK), so no request ever leaves the process.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import { bond, unbond } from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'
import { send as coreSend, setProvider } from '@molecule/api-sms'

import {
  createProvider,
  normalizePlivoMessageState,
  PLIVO_DEFAULT_BASE_URL,
  PLIVO_DEFAULT_TIMEOUT_MS,
  PlivoApiError,
  provider,
  smsPlivoSecretDefinitions,
} from '../index.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
const mockTrackBondFailure = vi.mocked(trackBondFailure)

const AUTH_ID = 'MA' + 'TESTAUTHID00000000'
const AUTH_TOKEN = 'test-auth-token'
const FROM = '+14155550100'
const TO = '+14155550123'
const UUID = 'db3ce55a-7f1d-11e1-8ea7-1231380bc196'
const BASIC = `Basic ${Buffer.from(`${AUTH_ID}:${AUTH_TOKEN}`).toString('base64')}`

/**
 * Builds a JSON `Response` the way Plivo answers.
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
 * Plivo's 202 answer to a send.
 * @param uuid - The message UUID to return.
 * @returns The response.
 */
const accepted = (uuid = UUID): Response =>
  jsonResponse(202, { api_id: 'api-1', message: 'message(s) queued', message_uuid: [uuid] })

/**
 * Reads one request the provider made.
 * @param index - Which fetch call.
 * @returns The URL, init, headers and parsed JSON body.
 */
const requestAt = (
  index = 0,
): {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: Record<string, unknown> | undefined
} => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body:
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : undefined,
  }
}

/**
 * Captures the rejection of a promise.
 * @param promise - The promise expected to reject.
 * @returns The rejection reason.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

describe('@molecule/api-sms-plivo provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.PLIVO_AUTH_ID = AUTH_ID
    process.env.PLIVO_AUTH_TOKEN = AUTH_TOKEN
    process.env.PLIVO_FROM_NUMBER = FROM
    delete process.env.PLIVO_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('exports and configuration', () => {
    it('exports a typed provider with the full SMSProvider surface', () => {
      expect(typeof provider.send).toBe('function')
      expect(typeof provider.sendBulk).toBe('function')
      expect(typeof provider.getStatus).toBe('function')
    })

    it("exports Plivo's default base URL and timeout", () => {
      expect(PLIVO_DEFAULT_BASE_URL).toBe('https://api.plivo.com/v1')
      expect(PLIVO_DEFAULT_TIMEOUT_MS).toBe(30_000)
    })

    it('does not read or validate secrets at creation time', () => {
      delete process.env.PLIVO_AUTH_ID
      delete process.env.PLIVO_AUTH_TOKEN
      delete process.env.PLIVO_FROM_NUMBER

      expect(() => createProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects config.timeoutMs %s at creation time',
      (timeoutMs) => {
        expect(() => createProvider({ timeoutMs })).toThrow(TypeError)
      },
    )

    it('registers its secret definitions at import time', () => {
      expect(smsPlivoSecretDefinitions.map((d) => [d.key, d.required])).toEqual([
        ['PLIVO_AUTH_ID', true],
        ['PLIVO_AUTH_TOKEN', true],
        ['PLIVO_FROM_NUMBER', true],
        ['PLIVO_BASE_URL', false],
      ])
      for (const definition of smsPlivoSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
        expect(definition.description).toMatch(/^Plivo .+ — .+/)
      }
    })

    it('works when bonded through the core @molecule/api-sms setProvider()', async () => {
      mockFetch.mockResolvedValueOnce(accepted())
      setProvider(provider)

      const result = await coreSend(TO, 'Hello from core')

      expect(result).toEqual({ id: UUID, status: 'queued', to: TO })
      expect(requestAt().body).toMatchObject({ dst: TO, text: 'Hello from core' })
    })
  })

  describe('send', () => {
    it('POSTs the Plivo message to /Account/{authId}/Message/ with Basic auth', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      const result = await provider.send(TO, 'Hello!')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers, body } = requestAt()
      expect(url).toBe(`https://api.plivo.com/v1/Account/${AUTH_ID}/Message/`)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('authorization')).toBe(BASIC)
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(body).toEqual({ src: FROM, dst: TO, text: 'Hello!', type: 'sms' })
      expect(result).toEqual({ id: UUID, status: 'queued', to: TO })
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('reads env vars on each call, not at import time', async () => {
      process.env.PLIVO_AUTH_ID = 'MALATEAUTHID'
      process.env.PLIVO_AUTH_TOKEN = 'late-token'
      process.env.PLIVO_FROM_NUMBER = '+14155550199'
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi')

      const { url, headers, body } = requestAt()
      expect(url).toBe('https://api.plivo.com/v1/Account/MALATEAUTHID/Message/')
      expect(headers.get('authorization')).toBe(
        `Basic ${Buffer.from('MALATEAUTHID:late-token').toString('base64')}`,
      )
      expect(body?.src).toBe('+14155550199')
    })

    it('prefers explicit config over env vars', async () => {
      mockFetch.mockResolvedValueOnce(accepted())
      const configured = createProvider({
        authId: 'MACONFIGID',
        authToken: 'config-token',
        defaultFrom: '+14155550111',
        baseUrl: 'https://plivo-proxy.example.com/v1',
      })

      await configured.send(TO, 'Hi')

      const { url, headers, body } = requestAt()
      expect(url).toBe('https://plivo-proxy.example.com/v1/Account/MACONFIGID/Message/')
      expect(headers.get('authorization')).toBe(
        `Basic ${Buffer.from('MACONFIGID:config-token').toString('base64')}`,
      )
      expect(body?.src).toBe('+14155550111')
    })

    it('uses options.from over the default sender', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi', { from: 'ACME' })

      expect(requestAt().body?.src).toBe('ACME')
    })

    it('honors the PLIVO_BASE_URL override (trailing slashes trimmed)', async () => {
      process.env.PLIVO_BASE_URL = 'https://broker.internal/plivo/v1//'
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi')

      expect(requestAt().url).toBe(`https://broker.internal/plivo/v1/Account/${AUTH_ID}/Message/`)
    })

    it('URL-encodes the Auth ID path segment', async () => {
      process.env.PLIVO_AUTH_ID = 'MA/../evil'
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi')

      expect(requestAt().url).toBe('https://api.plivo.com/v1/Account/MA%2F..%2Fevil/Message/')
    })

    it('maps callbackUrl and callbackMethod to url and method', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi', {
        callbackUrl: 'https://api.example.com/webhooks/plivo/sms-status',
        callbackMethod: 'GET',
      })

      expect(requestAt().body).toEqual({
        src: FROM,
        dst: TO,
        text: 'Hi',
        type: 'sms',
        url: 'https://api.example.com/webhooks/plivo/sms-status',
        method: 'GET',
      })
    })

    it('leaves out method when there is no callbackUrl', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi', { callbackMethod: 'POST' })

      const { body } = requestAt()
      expect(body).not.toHaveProperty('method')
      expect(body).not.toHaveProperty('url')
    })

    it('sends an MMS with media_urls when mediaUrls is non-empty', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Receipt', {
        mediaUrls: ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png'],
      })

      expect(requestAt().body).toEqual({
        src: FROM,
        dst: TO,
        text: 'Receipt',
        type: 'mms',
        media_urls: ['https://cdn.example.com/a.png', 'https://cdn.example.com/b.png'],
      })
    })

    it('sends type mms without media when asked explicitly', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Long text', { type: 'mms' })

      const { body } = requestAt()
      expect(body?.type).toBe('mms')
      expect(body).not.toHaveProperty('media_urls')
    })

    it('sends type sms for an empty mediaUrls list', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.send(TO, 'Hi', { mediaUrls: [] })

      const { body } = requestAt()
      expect(body?.type).toBe('sms')
      expect(body).not.toHaveProperty('media_urls')
    })

    it("refuses type 'sms' with mediaUrls before any request", async () => {
      await expect(
        provider.send(TO, 'Hi', { type: 'sms', mediaUrls: ['https://cdn.example.com/a.png'] }),
      ).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses options.scheduledAt (Plivo has no scheduled send) before any request', async () => {
      await expect(
        provider.send(TO, 'Later', { scheduledAt: new Date('2027-01-01T09:00:00Z') }),
      ).rejects.toThrow(/scheduledAt is not supported/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it("refuses a recipient containing Plivo's '<' multi-destination delimiter", async () => {
      await expect(provider.send(`${TO}<+14155550666`, 'Hi')).rejects.toThrow(/ONE recipient/)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('refuses an empty recipient', async () => {
      await expect(provider.send('  ', 'Hi')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['PLIVO_AUTH_ID' as const],
      ['PLIVO_AUTH_TOKEN' as const],
      ['PLIVO_FROM_NUMBER' as const],
    ])('throws a tagged config-missing error when %s is not set', async (key) => {
      delete process.env[key]

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain(`${key} is not set`)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })

    it('maps a Plivo JSON error to a PlivoApiError and reports the failure', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, { api_id: 'api-err-1', error: 'invalid destination number' }),
      )

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toBeInstanceOf(PlivoApiError)
      if (!(error instanceof PlivoApiError)) throw new Error('unreachable')
      expect(error.name).toBe('PlivoApiError')
      expect(error.status).toBe(400)
      expect(error.code).toBeUndefined()
      expect(error.body).toEqual({ api_id: 'api-err-1', error: 'invalid destination number' })
      expect(error.message).toBe('Plivo API error 400: invalid destination number')
      // Not a tagged molecule error: the API middleware must NOT echo Plivo's status.
      expect((error as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((error as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'send',
        error: { name: 'PlivoHttp400' },
      })
    })

    it('carries error_code as code and reports it as detail', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, { api_id: 'api-err-2', error: 'authentication failed', error_code: 401 }),
      )

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toBeInstanceOf(PlivoApiError)
      expect(error).toMatchObject({ status: 401, code: '401' })
      expect((error as Error).message).toBe('Plivo API error 401 (401): authentication failed')
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'send',
        error: { name: 'PlivoHttp401' },
        detail: 'error_code 401',
      })
    })

    it('keeps an object-valued error as JSON text', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(400, { error: { dst: ['is required'] } }))

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toMatchObject({ body: { error: '{"dst":["is required"]}' } })
    })

    it('maps a non-JSON error (a gateway 502 page) to a PlivoApiError', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toBeInstanceOf(PlivoApiError)
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect((error as Error).message).toBe('Plivo API error 502: <html>Bad Gateway</html>')
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'send',
        error: { name: 'PlivoHttp502' },
      })
    })

    it('reports an empty 5xx body as "no response body"', async () => {
      mockFetch.mockResolvedValueOnce(new Response('', { status: 503 }))

      await expect(provider.send(TO, 'Hi')).rejects.toThrow('Plivo API error 503: no response body')
    })

    it('treats a 2xx without a message_uuid as a PlivoApiError and reports it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(202, { api_id: 'api-3', message_uuid: [] }))

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toBeInstanceOf(PlivoApiError)
      expect((error as Error).message).toBe(
        'Plivo API error 202: the response carried no message_uuid',
      )
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'send',
        error: { name: 'PlivoHttp202' },
      })
    })

    it('rethrows a network failure after reporting it', async () => {
      const failure = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(failure)

      const error = await rejectionOf(provider.send(TO, 'Hi'))

      expect(error).toBe(failure)
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'send',
        error: { name: 'PlivoNetworkError' },
      })
    })

    it('reports a timeout as PlivoTimeout', async () => {
      mockFetch.mockRejectedValueOnce(
        new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      )

      await expect(provider.send(TO, 'Hi')).rejects.toThrow(/timeout/)
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'send',
        error: { name: 'PlivoTimeout' },
      })
    })

    it('never puts the phone number or message text into failure telemetry', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, { error: `invalid dst ${TO} for text "secret code 123456"` }),
      )

      await expect(provider.send(TO, 'secret code 123456')).rejects.toThrow(PlivoApiError)

      const telemetry = JSON.stringify(mockTrackBondFailure.mock.calls)
      expect(telemetry).not.toContain(TO)
      expect(telemetry).not.toContain('123456')
    })
  })

  describe('sendBulk', () => {
    const logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }

    beforeEach(() => {
      bond('logger', logger)
    })

    afterEach(() => {
      unbond('logger')
    })

    it('sends each message and aggregates the results', async () => {
      mockFetch
        .mockResolvedValueOnce(accepted('uuid-1'))
        .mockResolvedValueOnce(accepted('uuid-2'))
        .mockResolvedValueOnce(accepted('uuid-3'))

      const result = await provider.sendBulk([
        { to: '+14155550001', message: 'A' },
        { to: '+14155550002', message: 'B' },
        { to: '+14155550003', message: 'C' },
      ])

      expect(result).toEqual({
        results: [
          { id: 'uuid-1', status: 'queued', to: '+14155550001' },
          { id: 'uuid-2', status: 'queued', to: '+14155550002' },
          { id: 'uuid-3', status: 'queued', to: '+14155550003' },
        ],
        total: 3,
        successful: 3,
        failed: 0,
      })
      expect(mockFetch.mock.calls.map((_, index) => requestAt(index).body?.text)).toEqual([
        'A',
        'B',
        'C',
      ])
    })

    it('passes per-message Plivo options through', async () => {
      mockFetch.mockResolvedValueOnce(accepted())

      await provider.sendBulk([
        {
          to: TO,
          message: 'Pic',
          options: { from: '+14155550177', mediaUrls: ['https://cdn.example.com/p.png'] },
        },
      ])

      expect(requestAt().body).toEqual({
        src: '+14155550177',
        dst: TO,
        text: 'Pic',
        type: 'mms',
        media_urls: ['https://cdn.example.com/p.png'],
      })
    })

    it('counts a failed message instead of throwing, and logs it without the number', async () => {
      mockFetch
        .mockResolvedValueOnce(accepted('uuid-1'))
        .mockResolvedValueOnce(jsonResponse(400, { error: 'invalid destination number' }))
        .mockResolvedValueOnce(accepted('uuid-3'))

      const result = await provider.sendBulk([
        { to: '+14155550001', message: 'A' },
        { to: '+14155550002', message: 'B' },
        { to: '+14155550003', message: 'C' },
      ])

      expect(result.total).toBe(3)
      expect(result.successful).toBe(2)
      expect(result.failed).toBe(1)
      expect(result.results[1]).toEqual({ id: '', status: 'failed', to: '+14155550002' })
      expect(logger.warn).toHaveBeenCalledTimes(1)
      expect(logger.warn).toHaveBeenCalledWith(
        'Plivo SMS send failed for one bulk message',
        expect.objectContaining({ index: 1, error: expect.any(PlivoApiError) }),
      )
      expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('+14155550002')
    })

    it('fails every message (without requests) when credentials are missing', async () => {
      delete process.env.PLIVO_AUTH_ID

      const result = await provider.sendBulk([
        { to: '+14155550001', message: 'A' },
        { to: '+14155550002', message: 'B' },
      ])

      expect(result).toMatchObject({ total: 2, successful: 0, failed: 2 })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('returns empty results for empty input', async () => {
      const result = await provider.sendBulk([])

      expect(result).toEqual({ results: [], total: 0, successful: 0, failed: 0 })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getStatus', () => {
    it('GETs /Account/{authId}/Message/{uuid}/ and normalizes the state', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          api_id: 'api-4',
          message_uuid: UUID,
          message_state: 'delivered',
          error_code: '000',
          message_time: '2026-12-17 10:00:00+00:00',
          message_type: 'sms',
          to_number: '14155550123',
        }),
      )

      const status = await provider.getStatus(UUID)

      const { url, init, headers } = requestAt()
      if (!init) throw new Error('fetch was called without a RequestInit')
      expect(url).toBe(`https://api.plivo.com/v1/Account/${AUTH_ID}/Message/${UUID}/`)
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.body).toBeUndefined()
      expect(headers.get('authorization')).toBe(BASIC)
      expect(headers.has('content-type')).toBe(false)
      // No deliveredAt: message_time is the send time, not a delivery time.
      expect(status).toEqual({ id: UUID, status: 'delivered' })
    })

    it.each([
      ['queued', 'queued'],
      ['sent', 'sent'],
      ['delivered', 'delivered'],
      ['received', 'delivered'],
      ['read', 'delivered'],
      ['undelivered', 'failed'],
      ['failed', 'failed'],
      ['rejected', 'failed'],
      ['DELIVERED', 'delivered'],
      ['something-new', 'queued'],
    ])('maps message_state %s to %s', async (state, expected) => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { message_uuid: UUID, message_state: state }),
      )

      const status = await provider.getStatus(UUID)

      expect(status.status).toBe(expected)
      expect(normalizePlivoMessageState(state)).toBe(expected)
    })

    it('reads a missing state as queued', () => {
      expect(normalizePlivoMessageState(undefined)).toBe('queued')
    })

    it("names Plivo's state and error code on a failed message", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { message_uuid: UUID, message_state: 'undelivered', error_code: '30' }),
      )

      expect(await provider.getStatus(UUID)).toEqual({
        id: UUID,
        status: 'failed',
        error: 'Plivo message undelivered (error code 30)',
      })
    })

    it('accepts a numeric error_code', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { message_uuid: UUID, message_state: 'failed', error_code: 200 }),
      )

      expect((await provider.getStatus(UUID)).error).toBe('Plivo message failed (error code 200)')
    })

    it('leaves the "no error" code 000 out of the failure description', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { message_uuid: UUID, message_state: 'rejected', error_code: '000' }),
      )

      expect((await provider.getStatus(UUID)).error).toBe('Plivo message rejected')
    })

    it('sets no error on a message that has not failed', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { message_uuid: UUID, message_state: 'sent', error_code: '30' }),
      )

      expect(await provider.getStatus(UUID)).toEqual({ id: UUID, status: 'sent' })
    })

    it('falls back to the requested id when the response has no message_uuid', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { message_state: 'queued' }))

      expect(await provider.getStatus(UUID)).toEqual({ id: UUID, status: 'queued' })
    })

    it('URL-encodes the message id path segment', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { message_state: 'queued' }))

      await provider.getStatus('abc/../Call?x=1')

      expect(requestAt().url).toBe(
        `https://api.plivo.com/v1/Account/${AUTH_ID}/Message/abc%2F..%2FCall%3Fx%3D1/`,
      )
    })

    it.each(['', '.', '..'])('refuses the message id %j before any request', async (id) => {
      await expect(provider.getStatus(id)).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws a tagged config-missing error when credentials are missing', async () => {
      delete process.env.PLIVO_AUTH_TOKEN

      await expect(provider.getStatus(UUID)).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('maps a 404 to a PlivoApiError and reports it under getStatus', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(404, { api_id: 'api-5', error: 'not found' }))

      const error = await rejectionOf(provider.getStatus(UUID))

      expect(error).toBeInstanceOf(PlivoApiError)
      expect(error).toMatchObject({ status: 404, body: { api_id: 'api-5', error: 'not found' } })
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'getStatus',
        error: { name: 'PlivoHttp404' },
      })
    })

    it('treats a non-object 2xx body as a PlivoApiError and reports it', async () => {
      mockFetch.mockResolvedValueOnce(new Response('OK', { status: 200 }))

      await expect(provider.getStatus(UUID)).rejects.toThrow(
        'Plivo API error 200: the response was not a message object',
      )
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'getStatus',
        error: { name: 'PlivoHttp200' },
      })
    })

    it('rethrows a network failure after reporting it', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'))

      await expect(provider.getStatus(UUID)).rejects.toThrow('fetch failed')
      expect(mockTrackBondFailure).toHaveBeenCalledWith({
        bond: 'sms-plivo',
        operation: 'getStatus',
        error: { name: 'PlivoNetworkError' },
      })
    })
  })
})
