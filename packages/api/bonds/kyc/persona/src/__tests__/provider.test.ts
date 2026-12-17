/**
 * Tests for the Persona KYC provider.
 *
 * `globalThis.fetch` is stubbed with `vi.stubGlobal`, so no request ever
 * leaves the process. Webhooks are signed with a known secret exactly the way
 * Persona signs them.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { CreateKycSessionOptions, KycStatus } from '@molecule/api-kyc'
import { getSecretDefinition } from '@molecule/api-secrets'

import { PersonaApiError, PersonaRequestError, PersonaWebhookError } from '../errors.js'
import {
  createProvider,
  PERSONA_API_VERSION,
  PERSONA_DEFAULT_BASE_URL,
  PERSONA_DEFAULT_HOSTED_FLOW_URL,
  provider,
} from '../provider.js'
import { kycPersonaSecretDefinitions } from '../secrets.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const API_KEY = 'persona_sandbox_test_key'
const TEMPLATE_ID = 'itmpl_default'
const WEBHOOK_SECRET = 'wbhsec_test_secret'
const NOTE = JSON.stringify({
  molecule: { userId: 'user-1', type: 'document', metadata: { case_id: 'case-42' } },
})

const sessionOptions: CreateKycSessionOptions = {
  userId: 'user-1',
  type: 'document',
  returnUrl: 'https://app.example.com/verify/done',
  metadata: { case_id: 'case-42' },
}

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
 * Builds a Persona inquiry document (kebab-case, as the API returns it).
 * @param attributes - Attribute overrides.
 * @param meta - Optional top-level meta.
 * @param id - Inquiry id.
 * @returns The response body.
 */
const inquiryDocument = (
  attributes: Record<string, unknown> = {},
  meta?: Record<string, unknown>,
  id = 'inq_123',
): Record<string, unknown> => ({
  data: {
    type: 'inquiry',
    id,
    attributes: {
      status: 'created',
      'reference-id': 'user-1',
      note: NOTE,
      'expires-at': null,
      ...attributes,
    },
  },
  ...(meta ? { meta } : {}),
})

/**
 * Reads one fetch call. The bond always passes a `RequestInit`, so a call
 * without one fails here instead of letting later assertions pass vacuously.
 * @param index - Call index.
 * @returns URL, init, headers and parsed body.
 */
const fetchCall = (
  index = 0,
): { url: string; init: RequestInit; headers: Headers; body: unknown } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  if (!init) throw new Error(`fetch call ${index} was made without a RequestInit`)
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
  }
}

/**
 * Computes a Persona-Signature header for a body.
 * @param body - Raw body.
 * @param timestamp - Unix seconds.
 * @param secret - Webhook secret.
 * @returns The header value.
 */
const signatureHeader = (
  body: string | Buffer,
  timestamp = Math.floor(Date.now() / 1000),
  secret = WEBHOOK_SECRET,
): string => {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.`, 'utf8').update(body).digest('hex')
  return `t=${timestamp},v1=${v1}`
}

/**
 * Builds a Persona inquiry webhook event body.
 * @param name - Event name.
 * @param inquiryAttributes - Inquiry attribute overrides.
 * @returns The raw JSON body.
 */
const inquiryEvent = (name: string, inquiryAttributes: Record<string, unknown> = {}): string =>
  JSON.stringify({
    data: {
      type: 'event',
      id: 'evt_1',
      attributes: {
        name,
        'created-at': '2026-12-17T00:00:00.000Z',
        payload: {
          data: {
            type: 'inquiry',
            id: 'inq_123',
            attributes: {
              status: 'approved',
              'reference-id': 'user-1',
              note: NOTE,
              ...inquiryAttributes,
            },
          },
        },
      },
    },
  })

/**
 * Captures the rejection of a promise.
 * @param promise - The promise expected to reject.
 * @returns The rejection value.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

describe('Persona KYC provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = {
      ...originalEnv,
      PERSONA_API_KEY: API_KEY,
      PERSONA_TEMPLATE_ID: TEMPLATE_ID,
      PERSONA_WEBHOOK_SECRET: WEBHOOK_SECRET,
    }
    delete process.env.PERSONA_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('constants and exports', () => {
    it('exports the vendor defaults', () => {
      expect(PERSONA_DEFAULT_BASE_URL).toBe('https://withpersona.com/api/v1')
      expect(PERSONA_DEFAULT_HOSTED_FLOW_URL).toBe('https://inquiry.withpersona.com/verify')
      expect(PERSONA_API_VERSION).toBe('2023-01-05')
    })

    it('exports a provider implementing the full KYC contract plus resume', () => {
      for (const method of [
        'createVerificationSession',
        'getVerificationStatus',
        'cancelVerificationSession',
        'processWebhook',
        'resumeVerificationSession',
      ] as const) {
        expect(typeof provider[method]).toBe('function')
      }
    })

    it('exposes the public API from the barrel and keeps internals private', async () => {
      const barrel: Record<string, unknown> = await import('../index.js')
      for (const name of [
        'provider',
        'createProvider',
        'PERSONA_DEFAULT_BASE_URL',
        'PERSONA_DEFAULT_HOSTED_FLOW_URL',
        'PERSONA_API_VERSION',
        'PersonaApiError',
        'PersonaRequestError',
        'PersonaWebhookError',
        'verifyPersonaSignature',
        'kycPersonaSecretDefinitions',
      ]) {
        expect(barrel[name], name).toBeDefined()
      }
      for (const name of ['personaRequest', 'encodeNote', 'mapInquiryStatus']) {
        expect(barrel[name], name).toBeUndefined()
      }
    })

    it('registers every secret with a label, instructions, help URL and example', () => {
      expect(kycPersonaSecretDefinitions.map((definition) => definition.key)).toEqual([
        'PERSONA_API_KEY',
        'PERSONA_TEMPLATE_ID',
        'PERSONA_WEBHOOK_SECRET',
        'PERSONA_BASE_URL',
      ])
      for (const definition of kycPersonaSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
        expect(definition.description).toContain(' — ')
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
      }
      expect(
        kycPersonaSecretDefinitions.filter((definition) => definition.required).map((d) => d.key),
      ).toEqual(['PERSONA_API_KEY', 'PERSONA_TEMPLATE_ID', 'PERSONA_WEBHOOK_SECRET'])
    })
  })

  describe('createVerificationSession', () => {
    it('POSTs /inquiries with bearer auth, the pinned version and the exact payload', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, inquiryDocument({ 'expires-at': '2026-12-18T12:00:00.000Z' })),
      )

      const session = await createProvider().createVerificationSession(sessionOptions)

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const call = fetchCall()
      expect(call.url).toBe('https://withpersona.com/api/v1/inquiries')
      expect(call.init.method).toBe('POST')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(call.headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
      expect(call.headers.get('persona-version')).toBe('2023-01-05')
      expect(call.headers.get('key-inflection')).toBe('kebab')
      expect(call.headers.get('content-type')).toBe('application/json')
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.body).toEqual({
        data: {
          attributes: {
            'inquiry-template-id': TEMPLATE_ID,
            note: NOTE,
            'redirect-uri': 'https://app.example.com/verify/done',
          },
        },
        meta: { 'auto-create-account-reference-id': 'user-1' },
      })
      expect(session).toEqual({
        sessionId: 'inq_123',
        url: 'https://inquiry.withpersona.com/verify?inquiry-id=inq_123',
        expiresAt: Date.parse('2026-12-18T12:00:00.000Z'),
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('omits redirect-uri, empty metadata and a null expiry', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, inquiryDocument()))

      const session = await createProvider().createVerificationSession({
        userId: 'user-2',
        type: 'id_number',
        metadata: {},
      })

      const body = fetchCall().body as { data: { attributes: Record<string, unknown> } }
      expect(body.data.attributes).toEqual({
        'inquiry-template-id': TEMPLATE_ID,
        note: JSON.stringify({ molecule: { userId: 'user-2', type: 'id_number' } }),
      })
      expect(session).toEqual({
        sessionId: 'inq_123',
        url: 'https://inquiry.withpersona.com/verify?inquiry-id=inq_123',
      })
    })

    it.each([
      ['tmpl_legacy', 'template-id'],
      ['itmplv_pinned', 'inquiry-template-version-id'],
      ['itmpl_dynamic', 'inquiry-template-id'],
    ])('sends template %s as %s', async (templateId, attribute) => {
      process.env.PERSONA_TEMPLATE_ID = templateId
      mockFetch.mockResolvedValueOnce(jsonResponse(201, inquiryDocument()))

      await createProvider().createVerificationSession(sessionOptions)

      const body = fetchCall().body as { data: { attributes: Record<string, unknown> } }
      expect(body.data.attributes[attribute]).toBe(templateId)
      const templateKeys = Object.keys(body.data.attributes).filter((key) =>
        key.includes('template'),
      )
      expect(templateKeys).toEqual([attribute])
    })

    it('picks a per-type template and falls back to the default for unmapped types', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(201, inquiryDocument()))
        .mockResolvedValueOnce(jsonResponse(201, inquiryDocument()))
      const persona = createProvider({ templateIds: { address: 'itmpl_address' } })

      await persona.createVerificationSession({ userId: 'u', type: 'address' })
      await persona.createVerificationSession({ userId: 'u', type: 'document' })

      const first = fetchCall(0).body as { data: { attributes: Record<string, unknown> } }
      const second = fetchCall(1).body as { data: { attributes: Record<string, unknown> } }
      expect(first.data.attributes['inquiry-template-id']).toBe('itmpl_address')
      expect(second.data.attributes['inquiry-template-id']).toBe(TEMPLATE_ID)
    })

    it('prefers explicit apiKey / templateId options over the environment', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, inquiryDocument()))

      await createProvider({
        apiKey: 'persona_production_x',
        templateId: 'itmpl_opt',
      }).createVerificationSession(sessionOptions)

      const call = fetchCall()
      expect(call.headers.get('authorization')).toBe('Bearer persona_production_x')
      const body = call.body as { data: { attributes: Record<string, unknown> } }
      expect(body.data.attributes['inquiry-template-id']).toBe('itmpl_opt')
    })

    it('embeds a returned session token and honors a custom hosted-flow URL and version', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, inquiryDocument({}, { 'session-token': 'tok_abc' })),
      )

      const session = await createProvider({
        hostedFlowUrl: 'https://acme.withpersona.com/verify',
        apiVersion: '2022-09-01',
      }).createVerificationSession(sessionOptions)

      expect(session.url).toBe(
        'https://acme.withpersona.com/verify?inquiry-id=inq_123&session-token=tok_abc',
      )
      expect(fetchCall().headers.get('persona-version')).toBe('2022-09-01')
    })

    it('reads the environment lazily on every call (the shared provider included)', async () => {
      delete process.env.PERSONA_API_KEY
      await expect(provider.createVerificationSession(sessionOptions)).rejects.toThrow(
        /PERSONA_API_KEY/,
      )

      process.env.PERSONA_API_KEY = 'persona_sandbox_late'
      mockFetch.mockResolvedValueOnce(jsonResponse(201, inquiryDocument()))
      await provider.createVerificationSession(sessionOptions)

      expect(fetchCall().headers.get('authorization')).toBe('Bearer persona_sandbox_late')
    })

    it('throws the tagged config.notConfigured 503 when PERSONA_API_KEY is missing', async () => {
      delete process.env.PERSONA_API_KEY

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('PERSONA_API_KEY')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws the tagged config.notConfigured 503 when PERSONA_TEMPLATE_ID is missing', async () => {
      delete process.env.PERSONA_TEMPLATE_ID

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('PERSONA_TEMPLATE_ID')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects an empty userId before calling Persona', async () => {
      await expect(
        createProvider().createVerificationSession({ userId: '', type: 'document' }),
      ).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws PersonaApiError on a 4xx, reports it, and leaks neither key nor details', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(422, {
          errors: [{ title: 'Unprocessable Entity', details: 'reference user-1 is invalid' }],
        }),
      )

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toBeInstanceOf(PersonaApiError)
      expect(error).toMatchObject({
        name: 'PersonaApiError',
        status: 422,
        code: 'Unprocessable Entity',
        operation: 'createSession',
        body: {
          errors: [{ title: 'Unprocessable Entity', details: 'reference user-1 is invalid' }],
        },
        message: 'Persona createSession failed: HTTP 422 (Unprocessable Entity)',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(String(error)).not.toContain(API_KEY)
      expect(String(error)).not.toContain('reference user-1')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'createSession',
        error: { name: 'PersonaHttp422' },
      })
    })

    it('throws PersonaApiError on a 5xx with a non-JSON body', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toBeInstanceOf(PersonaApiError)
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect((error as Error).message).toBe('Persona createSession failed: HTTP 502')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'createSession',
        error: { name: 'PersonaHttp502' },
      })
    })

    it('throws PersonaRequestError on a network failure, keeping the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toBeInstanceOf(PersonaRequestError)
      expect(error).toMatchObject({ code: 'network', operation: 'createSession', cause })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'createSession',
        error: { name: 'PersonaNetwork' },
      })
    })

    it('aborts after timeoutMs and reports a timeout', async () => {
      mockFetch.mockImplementationOnce(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('This operation was aborted', 'AbortError')),
            )
          }),
      )

      const error = await rejectionOf(
        createProvider({ timeoutMs: 5 }).createVerificationSession(sessionOptions),
      )

      expect(error).toBeInstanceOf(PersonaRequestError)
      expect(error).toMatchObject({ code: 'timeout' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'createSession',
        error: { name: 'PersonaTimeout' },
      })
    })

    it.each([
      ['a non-JSON 2xx body', (): Response => new Response('ok', { status: 200 })],
      ['a 2xx body without an inquiry id', (): Response => jsonResponse(201, { data: {} })],
    ])('throws invalid_response for %s', async (_label, makeResponse) => {
      mockFetch.mockResolvedValueOnce(makeResponse())

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toBeInstanceOf(PersonaRequestError)
      expect(error).toMatchObject({ code: 'invalid_response' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'createSession',
        error: { name: 'PersonaInvalidResponse' },
      })
    })
  })

  describe('base URL', () => {
    it('honors PERSONA_BASE_URL and strips trailing slashes', async () => {
      process.env.PERSONA_BASE_URL = 'https://persona-proxy.example.com/api/v1/'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument()))

      await createProvider().getVerificationStatus('inq_123')

      expect(fetchCall().url).toBe('https://persona-proxy.example.com/api/v1/inquiries/inq_123')
    })

    it('prefers the baseUrl option over the environment', async () => {
      process.env.PERSONA_BASE_URL = 'https://ignored.example.com'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument()))

      await createProvider({ baseUrl: 'https://option.example.com/v1' }).getVerificationStatus(
        'inq_1',
      )

      expect(fetchCall().url).toBe('https://option.example.com/v1/inquiries/inq_1')
    })

    it('allows plain http only on localhost', async () => {
      process.env.PERSONA_BASE_URL = 'http://localhost:4010/api/v1'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument()))

      await createProvider().getVerificationStatus('inq_123')
      expect(fetchCall().url).toBe('http://localhost:4010/api/v1/inquiries/inq_123')

      process.env.PERSONA_BASE_URL = 'http://persona.internal/api/v1'
      await expect(createProvider().getVerificationStatus('inq_123')).rejects.toThrow(/https:\/\//)
      process.env.PERSONA_BASE_URL = 'not a url'
      await expect(createProvider().getVerificationStatus('inq_123')).rejects.toThrow(
        'PERSONA_BASE_URL is not a valid URL',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })
  })

  describe('getVerificationStatus', () => {
    it('GETs /inquiries/:id without a body and normalizes the inquiry', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'approved' })))

      const status = await createProvider().getVerificationStatus('inq_123')

      const call = fetchCall()
      expect(call.url).toBe('https://withpersona.com/api/v1/inquiries/inq_123')
      expect(call.init.method).toBe('GET')
      expect(call.init.body).toBeUndefined()
      expect(call.headers.get('content-type')).toBeNull()
      expect(call.headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
      expect(status).toEqual({ sessionId: 'inq_123', status: 'verified', type: 'document' })
    })

    it.each<[string, KycStatus, string | undefined]>([
      ['created', 'pending', undefined],
      ['pending', 'pending', undefined],
      ['completed', 'verified', undefined],
      ['approved', 'verified', undefined],
      ['needs_review', 'processing', undefined],
      ['failed', 'requires_input', 'failed'],
      ['declined', 'canceled', 'declined'],
      ['expired', 'canceled', 'expired'],
      ['some_future_status', 'pending', undefined],
    ])('maps Persona %s to %s', async (personaStatus, expected, errorCode) => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: personaStatus })))

      const status = await createProvider().getVerificationStatus('inq_123')

      expect(status.status).toBe(expected)
      expect(status.lastErrorCode).toBe(errorCode)
      if (errorCode) expect(status.lastErrorReason).toEqual(expect.any(String))
      else expect(status).not.toHaveProperty('lastErrorReason')
    })

    it('with requireApproval, counts only approved as verified', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'completed' })))
        .mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'approved' })))
      const persona = createProvider({ requireApproval: true })

      expect((await persona.getVerificationStatus('inq_123')).status).toBe('processing')
      expect((await persona.getVerificationStatus('inq_123')).status).toBe('verified')
    })

    it.each([null, 'Reviewed by hand', '{not json', '{"other":{"type":"document"}}'])(
      'ignores a note this bond did not write (%s)',
      async (note) => {
        mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ note })))

        const status = await createProvider().getVerificationStatus('inq_123')

        expect(status).not.toHaveProperty('type')
      },
    )

    it('URL-encodes the inquiry id and rejects an empty one', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument()))

      await createProvider().getVerificationStatus('inq/../x y')
      expect(fetchCall().url).toBe('https://withpersona.com/api/v1/inquiries/inq%2F..%2Fx%20y')

      await expect(createProvider().getVerificationStatus('')).rejects.toThrow(TypeError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('reports a 404 under the getStatus operation', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, { errors: [{ title: 'Record not found' }] }),
      )

      const error = await rejectionOf(createProvider().getVerificationStatus('inq_missing'))

      expect(error).toBeInstanceOf(PersonaApiError)
      expect(error).toMatchObject({ status: 404, code: 'Record not found', operation: 'getStatus' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'getStatus',
        error: { name: 'PersonaHttp404' },
      })
    })
  })

  describe('cancelVerificationSession', () => {
    it('expires an open inquiry', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'pending' })))
        .mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'expired' })))

      const status = await createProvider().cancelVerificationSession('inq_123')

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(fetchCall(0).init.method).toBe('GET')
      const expire = fetchCall(1)
      expect(expire.url).toBe('https://withpersona.com/api/v1/inquiries/inq_123/expire')
      expect(expire.init.method).toBe('POST')
      expect(expire.init.body).toBeUndefined()
      expect(status).toMatchObject({
        sessionId: 'inq_123',
        status: 'canceled',
        lastErrorCode: 'expired',
      })
    })

    it.each(['expired', 'declined'])(
      'is idempotent: an already %s inquiry is returned without expiring it again',
      async (personaStatus) => {
        mockFetch.mockResolvedValueOnce(
          jsonResponse(200, inquiryDocument({ status: personaStatus })),
        )

        const status = await createProvider().cancelVerificationSession('inq_123')

        expect(mockFetch).toHaveBeenCalledTimes(1)
        expect(status).toMatchObject({ status: 'canceled', lastErrorCode: personaStatus })
      },
    )

    it('reports a failed expire under the cancelSession operation', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'created' })))
        .mockResolvedValueOnce(jsonResponse(409, { errors: [{ title: 'Conflict' }] }))

      const error = await rejectionOf(createProvider().cancelVerificationSession('inq_123'))

      expect(error).toMatchObject({ status: 409, operation: 'cancelSession' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'cancelSession',
        error: { name: 'PersonaHttp409' },
      })
    })
  })

  describe('resumeVerificationSession', () => {
    it('POSTs /inquiries/:id/resume and returns a token-bearing hosted URL', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(
          200,
          inquiryDocument({ status: 'pending' }, { 'session-token': 'tok_resume' }),
        ),
      )

      const session = await createProvider().resumeVerificationSession('inq_123')

      const call = fetchCall()
      expect(call.url).toBe('https://withpersona.com/api/v1/inquiries/inq_123/resume')
      expect(call.init.method).toBe('POST')
      expect(call.init.body).toBeUndefined()
      expect(session).toEqual({
        sessionId: 'inq_123',
        url: 'https://inquiry.withpersona.com/verify?inquiry-id=inq_123&session-token=tok_resume',
      })
    })

    it('throws invalid_response when Persona returns no session token', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, inquiryDocument({ status: 'pending' })))

      const error = await rejectionOf(createProvider().resumeVerificationSession('inq_123'))

      expect(error).toBeInstanceOf(PersonaRequestError)
      expect(error).toMatchObject({ code: 'invalid_response', operation: 'resumeSession' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-persona',
        operation: 'resumeSession',
        error: { name: 'PersonaInvalidResponse' },
      })
    })
  })

  describe('processWebhook', () => {
    it('verifies the signature and normalizes inquiry.approved', async () => {
      const body = inquiryEvent('inquiry.approved')

      const event = await createProvider().processWebhook(
        { 'persona-signature': signatureHeader(body) },
        body,
      )

      expect(event).toEqual({
        type: 'verification.verified',
        sessionId: 'inq_123',
        userId: 'user-1',
        verificationType: 'document',
        metadata: { case_id: 'case-42' },
        raw: JSON.parse(body),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['inquiry.completed', 'verification.verified', undefined],
      ['inquiry.failed', 'verification.requires_input', 'failed'],
      ['inquiry.declined', 'verification.canceled', 'declined'],
      ['inquiry.expired', 'verification.canceled', 'expired'],
    ])('normalizes %s to %s', async (name, type, errorCode) => {
      const body = inquiryEvent(name)

      const event = await createProvider().processWebhook(
        { 'persona-signature': signatureHeader(body) },
        body,
      )

      expect(event.type).toBe(type)
      expect(event.lastErrorCode).toBe(errorCode)
      if (errorCode) expect(event.lastErrorReason).toEqual(expect.any(String))
    })

    it('with requireApproval, refuses inquiry.completed as unsupported', async () => {
      const body = inquiryEvent('inquiry.completed')

      const error = await rejectionOf(
        createProvider({ requireApproval: true }).processWebhook(
          { 'persona-signature': signatureHeader(body) },
          body,
        ),
      )

      expect(error).toBeInstanceOf(PersonaWebhookError)
      expect(error).toMatchObject({ reason: 'unsupported_event' })
    })

    it('reads snake_case webhook payloads', async () => {
      const body = JSON.stringify({
        data: {
          type: 'event',
          attributes: {
            name: 'inquiry.approved',
            created_at: '2026-12-17T00:00:00.000Z',
            payload: {
              data: {
                type: 'inquiry',
                id: 'inq_snake',
                attributes: { reference_id: 'user-s', note: NOTE },
              },
            },
          },
        },
      })

      const event = await createProvider().processWebhook(
        { 'persona-signature': signatureHeader(body) },
        body,
      )

      expect(event).toMatchObject({
        sessionId: 'inq_snake',
        userId: 'user-s',
        verificationType: 'document',
      })
    })

    it('reads camelCase webhook payloads', async () => {
      const body = JSON.stringify({
        data: {
          attributes: {
            name: 'inquiry.failed',
            payload: { data: { id: 'inq_camel', attributes: { referenceId: 'user-c' } } },
          },
        },
      })

      const event = await createProvider().processWebhook(
        { 'persona-signature': signatureHeader(body) },
        body,
      )

      expect(event).toMatchObject({
        type: 'verification.requires_input',
        sessionId: 'inq_camel',
        userId: 'user-c',
      })
      expect(event).not.toHaveProperty('metadata')
    })

    it('falls back to the user id stored in the note when reference-id is absent', async () => {
      const body = inquiryEvent('inquiry.approved', { 'reference-id': null })

      const event = await createProvider().processWebhook(
        { 'persona-signature': signatureHeader(body) },
        body,
      )

      expect(event.userId).toBe('user-1')
    })

    it('accepts a Buffer body, a mixed-case header name and an array header value', async () => {
      const body = Buffer.from(inquiryEvent('inquiry.approved'), 'utf8')

      const event = await createProvider().processWebhook(
        { 'Persona-Signature': [signatureHeader(body)] },
        body,
      )

      expect(event.sessionId).toBe('inq_123')
    })

    it('accepts a rotating-secret header where only the second set matches', async () => {
      const body = inquiryEvent('inquiry.approved')
      const header = `${signatureHeader(body, undefined, 'wbhsec_old')} ${signatureHeader(body)}`

      const event = await createProvider().processWebhook({ 'persona-signature': header }, body)

      expect(event.type).toBe('verification.verified')
    })

    it('uses the webhookSecret option and the webhookToleranceSeconds option', async () => {
      const body = inquiryEvent('inquiry.approved')
      const old = Math.floor(Date.now() / 1000) - 600
      const persona = createProvider({
        webhookSecret: 'wbhsec_option',
        webhookToleranceSeconds: 900,
      })

      const event = await persona.processWebhook(
        { 'persona-signature': signatureHeader(body, old, 'wbhsec_option') },
        body,
      )

      expect(event.sessionId).toBe('inq_123')
    })

    it.each<[string, () => { headers: Record<string, string>; body: string }]>([
      ['signature_missing', () => ({ headers: {}, body: inquiryEvent('inquiry.approved') })],
      [
        'signature_malformed',
        () => ({
          headers: { 'persona-signature': 'v1=abc' },
          body: inquiryEvent('inquiry.approved'),
        }),
      ],
      [
        'signature_mismatch',
        () => {
          const body = inquiryEvent('inquiry.approved')
          return {
            headers: { 'persona-signature': signatureHeader(body) },
            body: body.replace('user-1', 'user-2'),
          }
        },
      ],
      [
        'signature_mismatch',
        () => {
          const body = inquiryEvent('inquiry.approved')
          return {
            headers: { 'persona-signature': signatureHeader(body, undefined, 'wbhsec_wrong') },
            body,
          }
        },
      ],
      [
        'signature_expired',
        () => {
          const body = inquiryEvent('inquiry.approved')
          return {
            headers: {
              'persona-signature': signatureHeader(body, Math.floor(Date.now() / 1000) - 3_600),
            },
            body,
          }
        },
      ],
    ])('refuses with %s', async (reason, build) => {
      const { headers, body } = build()

      const error = await rejectionOf(createProvider().processWebhook(headers, body))

      expect(error).toBeInstanceOf(PersonaWebhookError)
      expect(error).toMatchObject({ reason })
      expect(String(error)).not.toContain(WEBHOOK_SECRET)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each<[string, string, string]>([
      ['invalid JSON', '{not json', 'invalid_payload'],
      ['a non-object JSON value', '[]', 'invalid_payload'],
      [
        'an event without an inquiry id',
        JSON.stringify({
          data: { attributes: { name: 'inquiry.approved', payload: { data: {} } } },
        }),
        'invalid_payload',
      ],
      ['an unsupported inquiry event', inquiryEvent('inquiry.started'), 'unsupported_event'],
      ['a non-inquiry event', inquiryEvent('account.created'), 'unsupported_event'],
      [
        'an event without a name',
        JSON.stringify({ data: { attributes: {} } }),
        'unsupported_event',
      ],
    ])('refuses a correctly signed body with %s', async (_label, body, reason) => {
      const error = await rejectionOf(
        createProvider().processWebhook({ 'persona-signature': signatureHeader(body) }, body),
      )

      expect(error).toBeInstanceOf(PersonaWebhookError)
      expect(error).toMatchObject({ reason })
    })

    it('throws the tagged config.notConfigured 503 when PERSONA_WEBHOOK_SECRET is missing', async () => {
      delete process.env.PERSONA_WEBHOOK_SECRET
      const body = inquiryEvent('inquiry.approved')

      const error = await rejectionOf(
        createProvider().processWebhook({ 'persona-signature': signatureHeader(body) }, body),
      )

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('PERSONA_WEBHOOK_SECRET')
    })
  })
})
