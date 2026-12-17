/**
 * Tests for the Onfido KYC provider.
 *
 * `globalThis.fetch` is stubbed with `vi.stubGlobal`, so no request leaves
 * the process. Webhook signatures are computed with a known token.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'
import type { CreateKycSessionOptions, KycSessionStatus } from '@molecule/api-kyc'

import {
  OnfidoApiError,
  OnfidoCancelUnsupportedError,
  OnfidoRequestError,
  OnfidoWebhookError,
} from '../errors.js'
import { createProvider, provider } from '../provider.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const API_TOKEN = 'api_sandbox.test-token'
const WEBHOOK_TOKEN = 'test-webhook-token'
const WORKFLOW_ID = 'wf-123'
const EU = 'https://api.eu.onfido.com/v3.6'

const mockFetch = vi.fn<typeof fetch>()

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

/**
 * Returns the URL and init of the n-th fetch call.
 *
 * @param index - Zero-based call index.
 * @returns The call's URL and init.
 */
const call = (index: number): { url: string; init: RequestInit } => {
  const args = mockFetch.mock.calls[index]
  if (!args) throw new Error(`fetch call ${index} was not made`)
  return { url: String(args[0]), init: args[1] ?? {} }
}

/**
 * Parses the JSON body sent with the n-th fetch call.
 *
 * @param index - Zero-based call index.
 * @returns The parsed body.
 */
const sentBody = (index: number): unknown => JSON.parse(String(call(index).init.body))

/**
 * Awaits a promise expected to reject and returns the rejection.
 *
 * @param promise - The promise.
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

const sign = (body: string | Buffer, token: string = WEBHOOK_TOKEN): string =>
  createHmac('sha256', token).update(body).digest('hex')

const applicant = { id: 'app-1', href: '/v3.6/applicants/app-1' }

const workflowRun = {
  id: 'run-1',
  applicant_id: 'app-1',
  workflow_id: WORKFLOW_ID,
  status: 'awaiting_input',
  customer_user_id: 'user-1',
  tags: ['case_id:case-42', 'molecule_user_id:user-1', 'molecule_verification_type:document'],
  link: {
    url: 'https://eu.onfido.app/l/abc',
    completed_redirect_url: 'https://app.example.com/verify/done',
    expired_redirect_url: 'https://app.example.com/verify/done',
    expires_at: '2030-01-02T03:04:05Z',
  },
}

const check = {
  id: 'chk-1',
  applicant_id: 'app-1',
  status: 'awaiting_applicant',
  result: null,
  form_uri: 'https://onfido.com/information/abc',
  tags: ['molecule_user_id:user-1', 'molecule_verification_type:document'],
}

const sessionOptions: CreateKycSessionOptions = {
  userId: 'user-1',
  type: 'document',
  returnUrl: 'https://app.example.com/verify/done',
  metadata: { case_id: 'case-42' },
}

describe('Onfido provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.ONFIDO_API_TOKEN = API_TOKEN
    process.env.ONFIDO_WEBHOOK_TOKEN = WEBHOOK_TOKEN
    process.env.ONFIDO_WORKFLOW_ID = WORKFLOW_ID
    delete process.env.ONFIDO_REGION
    delete process.env.ONFIDO_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('createVerificationSession — Studio workflow run', () => {
    it('creates an applicant, then a workflow run with the hosted link', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(workflowRun, 201))

      const session = await createProvider().createVerificationSession(sessionOptions)

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(call(0).url).toBe(`${EU}/applicants`)
      expect(call(0).init).toMatchObject({
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Token token=${API_TOKEN}`,
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
      })
      expect(call(0).init.signal).toBeInstanceOf(AbortSignal)
      expect(sentBody(0)).toEqual({})

      expect(call(1).url).toBe(`${EU}/workflow_runs`)
      expect(call(1).init).toMatchObject({ method: 'POST', redirect: 'error' })
      expect(sentBody(1)).toEqual({
        workflow_id: WORKFLOW_ID,
        applicant_id: 'app-1',
        customer_user_id: 'user-1',
        tags: ['case_id:case-42', 'molecule_user_id:user-1', 'molecule_verification_type:document'],
        link: {
          completed_redirect_url: 'https://app.example.com/verify/done',
          expired_redirect_url: 'https://app.example.com/verify/done',
        },
      })

      expect(session).toEqual({
        sessionId: 'workflow_run:run-1',
        url: 'https://eu.onfido.app/l/abc',
        expiresAt: Date.parse('2030-01-02T03:04:05Z'),
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('sends applicant details from the applicantDetails hook in snake_case', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(workflowRun, 201))
      const applicantDetails = vi.fn().mockResolvedValue({
        firstName: 'Jane',
        lastName: 'Doe',
        email: 'jane@example.com',
        dob: '1990-01-31',
        phoneNumber: '+447700900000',
        countryOfResidence: 'GBR',
      })

      await createProvider({ applicantDetails }).createVerificationSession(sessionOptions)

      expect(applicantDetails).toHaveBeenCalledExactlyOnceWith(sessionOptions)
      expect(sentBody(0)).toEqual({
        first_name: 'Jane',
        last_name: 'Doe',
        email: 'jane@example.com',
        dob: '1990-01-31',
        phone_number: '+447700900000',
        location: { country_of_residence: 'GBR' },
      })
    })

    it('omits the link without a returnUrl and tolerates a run without a link', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json({ id: 'run-2', status: 'awaiting_input' }, 201))

      const session = await createProvider().createVerificationSession({
        userId: 'user-2',
        type: 'id_number',
      })

      expect(sentBody(1)).toEqual({
        workflow_id: WORKFLOW_ID,
        applicant_id: 'app-1',
        customer_user_id: 'user-2',
        tags: ['molecule_user_id:user-2', 'molecule_verification_type:id_number'],
      })
      expect(session).toEqual({ sessionId: 'workflow_run:run-2', url: null })
    })

    it('prefers the workflowId option over ONFIDO_WORKFLOW_ID', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(workflowRun, 201))

      await createProvider({ workflowId: 'wf-option' }).createVerificationSession(sessionOptions)

      expect(sentBody(1)).toMatchObject({ workflow_id: 'wf-option' })
    })

    it('lets the bond keys win over metadata keys of the same name', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(workflowRun, 201))

      await createProvider().createVerificationSession({
        userId: 'user-1',
        type: 'document',
        metadata: { molecule_user_id: 'spoofed', note: 'a:b' },
      })

      expect(sentBody(1)).toMatchObject({
        tags: ['molecule_user_id:user-1', 'note:a:b', 'molecule_verification_type:document'],
      })
    })
  })

  describe('createVerificationSession — classic check', () => {
    beforeEach(() => {
      delete process.env.ONFIDO_WORKFLOW_ID
    })

    it('creates an applicant, then a check with the applicant form', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(check, 201))

      const session = await createProvider().createVerificationSession(sessionOptions)

      expect(call(1).url).toBe(`${EU}/checks`)
      expect(call(1).init).toMatchObject({ method: 'POST', redirect: 'error' })
      expect(sentBody(1)).toEqual({
        applicant_id: 'app-1',
        report_names: ['document', 'facial_similarity_photo'],
        applicant_provides_data: true,
        suppress_form_emails: true,
        tags: ['case_id:case-42', 'molecule_user_id:user-1', 'molecule_verification_type:document'],
        redirect_uri: 'https://app.example.com/verify/done',
      })
      expect(session).toEqual({
        sessionId: 'check:chk-1',
        url: 'https://onfido.com/information/abc',
      })
    })

    it.each([
      ['id_number', ['identity_enhanced']],
      ['address', ['proof_of_address']],
    ] as const)('requests the default reports for %s', async (type, reportNames) => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json({ id: 'chk-2', status: 'awaiting_applicant' }, 201))

      const session = await createProvider().createVerificationSession({ userId: 'u', type })

      expect(sentBody(1)).toMatchObject({ report_names: reportNames })
      expect(sentBody(1)).not.toHaveProperty('redirect_uri')
      expect(session).toEqual({ sessionId: 'check:chk-2', url: null })
    })

    it('uses checkReportNames overrides and falls back per type', async () => {
      const custom = createProvider({ checkReportNames: { document: ['document'] } })
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(check, 201))
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(check, 201))

      await custom.createVerificationSession({ userId: 'u', type: 'document' })
      await custom.createVerificationSession({ userId: 'u', type: 'address' })

      expect(sentBody(1)).toMatchObject({ report_names: ['document'] })
      expect(sentBody(3)).toMatchObject({ report_names: ['proof_of_address'] })
    })
  })

  describe('createVerificationSession — validation and configuration', () => {
    it.each([
      ['an empty userId', { userId: '', type: 'document' }],
      ['an unknown type', { userId: 'u', type: 'selfie' }],
      ['a metadata key with a colon', { userId: 'u', type: 'document', metadata: { 'a:b': 'x' } }],
      ['an empty metadata key', { userId: 'u', type: 'document', metadata: { '': 'x' } }],
      ['a tag over 128 characters', { userId: 'u'.repeat(120), type: 'document' }],
      [
        'more than 28 metadata entries',
        {
          userId: 'u',
          type: 'document',
          metadata: Object.fromEntries(Array.from({ length: 29 }, (_, i) => [`k${i}`, 'v'])),
        },
      ],
    ])('throws a TypeError for %s before any request', async (_label, options) => {
      const error = await rejectionOf(
        createProvider().createVerificationSession(options as CreateKycSessionOptions),
      )
      expect(error).toBeInstanceOf(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('accepts exactly 28 metadata entries', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(workflowRun, 201))
      const metadata = Object.fromEntries(Array.from({ length: 28 }, (_, i) => [`k${i}`, 'v']))

      await createProvider().createVerificationSession({ userId: 'u', type: 'document', metadata })

      expect((sentBody(1) as { tags: string[] }).tags).toHaveLength(30)
    })

    it('throws a tagged config.notConfigured error when ONFIDO_API_TOKEN is missing', async () => {
      delete process.env.ONFIDO_API_TOKEN

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/ONFIDO_API_TOKEN/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('prefers the apiToken option over ONFIDO_API_TOKEN', async () => {
      delete process.env.ONFIDO_API_TOKEN
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json(workflowRun, 201))

      await createProvider({ apiToken: 'api_live.option' }).createVerificationSession(
        sessionOptions,
      )

      expect(call(0).init.headers).toMatchObject({ Authorization: 'Token token=api_live.option' })
    })

    it.each([
      ['us', 'https://api.us.onfido.com/v3.6'],
      ['ca', 'https://api.ca.onfido.com/v3.6'],
    ])('targets the %s region host from ONFIDO_REGION', async (region, base) => {
      process.env.ONFIDO_REGION = region
      mockFetch.mockResolvedValueOnce(json(workflowRun))

      await createProvider().getVerificationStatus('workflow_run:run-1')

      expect(call(0).url).toBe(`${base}/workflow_runs/run-1`)
    })

    it('honors ONFIDO_BASE_URL and the baseUrl option, trimming trailing slashes', async () => {
      process.env.ONFIDO_BASE_URL = 'http://localhost:4010/v3.6/'
      mockFetch.mockResolvedValueOnce(json(workflowRun))
      mockFetch.mockResolvedValueOnce(json(workflowRun))

      await createProvider().getVerificationStatus('workflow_run:run-1')
      await createProvider({ baseUrl: 'https://proxy.test/onfido' }).getVerificationStatus(
        'workflow_run:run-1',
      )

      expect(call(0).url).toBe('http://localhost:4010/v3.6/workflow_runs/run-1')
      expect(call(1).url).toBe('https://proxy.test/onfido/workflow_runs/run-1')
    })

    it('rejects an unknown ONFIDO_REGION without a request', async () => {
      process.env.ONFIDO_REGION = 'mars'

      await expect(createProvider().getVerificationStatus('check:chk-1')).rejects.toThrow(
        'ONFIDO_REGION must be one of eu, us or ca',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('vendor failures', () => {
    it('throws OnfidoApiError on a 4xx and reports it to telemetry', async () => {
      mockFetch.mockResolvedValueOnce(
        json(
          {
            error: {
              type: 'validation_error',
              message: 'There was a validation error on this request: Jane Doe',
              fields: { email: ['invalid format'] },
            },
          },
          422,
        ),
      )

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toBeInstanceOf(OnfidoApiError)
      expect(error).toMatchObject({
        name: 'OnfidoApiError',
        status: 422,
        code: 'validation_error',
        operation: 'createApplicant',
        body: {
          type: 'validation_error',
          message: 'There was a validation error on this request: Jane Doe',
          fields: { email: ['invalid format'] },
        },
        message: 'Onfido createApplicant failed: HTTP 422 (validation_error)',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect((error as Error).message).not.toContain(API_TOKEN)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'createApplicant',
        error: { name: 'OnfidoHttp422' },
        detail: 'validation_error',
      })
    })

    it('throws OnfidoApiError without a code on a non-JSON 5xx', async () => {
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toBeInstanceOf(OnfidoApiError)
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect((error as Error).message).toBe('Onfido createWorkflowRun failed: HTTP 502')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'createWorkflowRun',
        error: { name: 'OnfidoHttp502' },
      })
    })

    it('throws OnfidoRequestError on a network failure and reports it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(createProvider().getVerificationStatus('check:chk-1'))

      expect(error).toBeInstanceOf(OnfidoRequestError)
      expect(error).toMatchObject({ code: 'network', operation: 'getStatus', cause })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'getStatus',
        error: { name: 'OnfidoNetwork' },
        detail: 'network',
      })
    })

    it('aborts after timeoutMs and reports a timeout', async () => {
      mockFetch.mockImplementationOnce(
        (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            )
          }),
      )

      const error = await rejectionOf(
        createProvider({ timeoutMs: 5 }).getVerificationStatus('workflow_run:run-1'),
      )

      expect(error).toBeInstanceOf(OnfidoRequestError)
      expect(error).toMatchObject({ code: 'timeout', message: 'Onfido getStatus failed: timeout' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'getStatus',
        error: { name: 'OnfidoTimeout' },
        detail: 'timeout',
      })
    })

    it('treats a 2xx non-JSON body as an invalid response', async () => {
      mockFetch.mockResolvedValueOnce(new Response('ok', { status: 200 }))

      const error = await rejectionOf(createProvider().getVerificationStatus('check:chk-1'))

      expect(error).toMatchObject({ name: 'OnfidoRequestError', code: 'invalid_response' })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'getStatus',
        error: { name: 'OnfidoInvalidResponse' },
        detail: 'invalid_response',
      })
    })

    it.each([
      ['createApplicant', [json({}, 201)]],
      ['createWorkflowRun', [json(applicant, 201), json({ status: 'awaiting_input' }, 201)]],
    ])('treats a created object without an id as invalid (%s)', async (operation, responses) => {
      for (const response of responses) mockFetch.mockResolvedValueOnce(response)

      const error = await rejectionOf(createProvider().createVerificationSession(sessionOptions))

      expect(error).toMatchObject({ code: 'invalid_response', operation })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation,
        error: { name: 'OnfidoInvalidResponse' },
        detail: 'invalid_response',
      })
    })

    it('treats a check creation without an id as invalid', async () => {
      delete process.env.ONFIDO_WORKFLOW_ID
      mockFetch.mockResolvedValueOnce(json(applicant, 201))
      mockFetch.mockResolvedValueOnce(json({ status: 'awaiting_applicant' }, 201))

      await expect(
        createProvider().createVerificationSession(sessionOptions),
      ).rejects.toMatchObject({ code: 'invalid_response', operation: 'createCheck' })
    })
  })

  describe('getVerificationStatus', () => {
    it('GETs the workflow run and normalizes it', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...workflowRun, status: 'approved' }))

      const status = await createProvider().getVerificationStatus('workflow_run:run-1')

      expect(call(0).url).toBe(`${EU}/workflow_runs/run-1`)
      expect(call(0).init).toMatchObject({
        method: 'GET',
        redirect: 'error',
        headers: { Authorization: `Token token=${API_TOKEN}`, Accept: 'application/json' },
      })
      expect(call(0).init.body).toBeUndefined()
      expect(call(0).init.headers).not.toHaveProperty('Content-Type')
      expect(status).toEqual({
        sessionId: 'workflow_run:run-1',
        status: 'verified',
        type: 'document',
        lastErrorCode: undefined,
        lastErrorReason: undefined,
      })
    })

    it.each<[string, Record<string, unknown>, Partial<KycSessionStatus>]>([
      ['approved', {}, { status: 'verified' }],
      [
        'declined',
        { reasons: ['document_expired', '', 'face_mismatch'] },
        {
          status: 'requires_input',
          lastErrorCode: 'declined',
          lastErrorReason: 'document_expired, face_mismatch',
        },
      ],
      ['declined', { reasons: [] }, { status: 'requires_input', lastErrorReason: undefined }],
      [
        'error',
        { error: { type: 'task_failed', message: 'Task timed out' } },
        {
          status: 'requires_input',
          lastErrorCode: 'task_failed',
          lastErrorReason: 'Task timed out',
        },
      ],
      ['error', {}, { status: 'requires_input', lastErrorCode: 'error' }],
      ['abandoned', {}, { status: 'canceled', lastErrorCode: 'abandoned' }],
      ['review', {}, { status: 'processing' }],
      ['processing', {}, { status: 'processing' }],
      ['awaiting_client_input', {}, { status: 'processing' }],
      ['awaiting_input', {}, { status: 'pending' }],
      ['something_new', {}, { status: 'pending' }],
    ])('maps workflow run status %s', async (runStatus, extra, expected) => {
      mockFetch.mockResolvedValueOnce(json({ ...workflowRun, ...extra, status: runStatus }))

      const status = await createProvider().getVerificationStatus('workflow_run:run-1')

      expect(status).toMatchObject(expected)
    })

    it.each<[string, string | null, Partial<KycSessionStatus>]>([
      ['complete', 'clear', { status: 'verified' }],
      ['complete', 'consider', { status: 'requires_input', lastErrorCode: 'consider' }],
      ['complete', null, { status: 'processing' }],
      ['withdrawn', null, { status: 'canceled', lastErrorCode: 'withdrawn' }],
      ['in_progress', null, { status: 'processing' }],
      ['paused', null, { status: 'processing' }],
      ['reopened', null, { status: 'processing' }],
      ['awaiting_applicant', null, { status: 'pending' }],
      ['something_new', null, { status: 'pending' }],
    ])('maps check status %s / result %s', async (checkStatus, result, expected) => {
      mockFetch.mockResolvedValueOnce(json({ ...check, status: checkStatus, result }))

      const status = await createProvider().getVerificationStatus('check:chk-1')

      expect(call(0).url).toBe(`${EU}/checks/chk-1`)
      expect(status).toMatchObject({ sessionId: 'check:chk-1', type: 'document', ...expected })
    })

    it('leaves type undefined when the object carries no type tag', async () => {
      mockFetch.mockResolvedValueOnce(json({ id: 'run-1', status: 'processing', tags: ['x'] }))

      const status = await createProvider().getVerificationStatus('workflow_run:run-1')

      expect(status.type).toBeUndefined()
    })

    it('URL-encodes the raw Onfido id', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...check, id: 'a/b c' }))

      await createProvider().getVerificationStatus('check:a/b c')

      expect(call(0).url).toBe(`${EU}/checks/a%2Fb%20c`)
    })

    it.each(['run-1', 'applicant:app-1', 'workflow_run:'])(
      'rejects session id %j without a request',
      async (sessionId) => {
        await expect(createProvider().getVerificationStatus(sessionId)).rejects.toThrow(TypeError)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws OnfidoApiError on a 404 and reports it', async () => {
      mockFetch.mockResolvedValueOnce(
        json({ error: { type: 'resource_not_found', message: 'Not found' } }, 404),
      )

      await expect(createProvider().getVerificationStatus('check:missing')).rejects.toMatchObject({
        name: 'OnfidoApiError',
        status: 404,
        code: 'resource_not_found',
      })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'getStatus',
        error: { name: 'OnfidoHttp404' },
        detail: 'resource_not_found',
      })
    })
  })

  describe('cancelVerificationSession', () => {
    it('returns an abandoned workflow run as canceled (idempotent)', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...workflowRun, status: 'abandoned' }))

      const status = await createProvider().cancelVerificationSession('workflow_run:run-1')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(call(0).init.method).toBe('GET')
      expect(status).toMatchObject({ sessionId: 'workflow_run:run-1', status: 'canceled' })
    })

    it('returns a withdrawn check as canceled', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...check, status: 'withdrawn' }))

      await expect(
        createProvider().cancelVerificationSession('check:chk-1'),
      ).resolves.toMatchObject({ status: 'canceled', lastErrorCode: 'withdrawn' })
    })

    it.each([
      ['awaiting_input', 'pending'],
      ['approved', 'verified'],
    ])(
      'refuses to cancel a run in %s (Onfido has no cancel API)',
      async (runStatus, currentStatus) => {
        mockFetch.mockResolvedValueOnce(json({ ...workflowRun, status: runStatus }))

        const error = await rejectionOf(
          createProvider().cancelVerificationSession('workflow_run:run-1'),
        )

        expect(error).toBeInstanceOf(OnfidoCancelUnsupportedError)
        expect(error).toMatchObject({ currentStatus })
        expect((error as Error).message).toContain('workflow_run:run-1')
        expect(mockFetch).toHaveBeenCalledTimes(1)
      },
    )
  })

  describe('processWebhook', () => {
    /**
     * Builds a signed Onfido webhook request.
     *
     * @param payload - The `payload` object.
     * @param token - The signing token.
     * @returns The headers and raw body.
     */
    const signed = (
      payload: Record<string, unknown>,
      token: string = WEBHOOK_TOKEN,
    ): { headers: Record<string, string>; body: string } => {
      const body = JSON.stringify({ payload })
      return { headers: { 'x-sha2-signature': sign(body, token) }, body }
    }

    const runCompleted = (
      resource: Record<string, unknown> | undefined,
    ): Record<string, unknown> => ({
      resource_type: 'workflow_run',
      action: 'workflow_run.completed',
      object: {
        id: 'run-1',
        status: resource?.status ?? 'approved',
        completed_at_iso8601: '2030-01-01T00:00:00Z',
        href: `${EU}/workflow_runs/run-1`,
      },
      ...(resource ? { resource } : {}),
    })

    const checkEvent = (action: string): Record<string, unknown> => ({
      resource_type: 'check',
      action,
      object: { id: 'chk-1', status: 'complete', href: `${EU}/checks/chk-1` },
    })

    it('normalizes an approved workflow run from the embedded resource without a request', async () => {
      const { headers, body } = signed(runCompleted({ ...workflowRun, status: 'approved' }))

      const event = await createProvider().processWebhook(headers, body)

      expect(mockFetch).not.toHaveBeenCalled()
      expect(event).toEqual({
        type: 'verification.verified',
        sessionId: 'workflow_run:run-1',
        userId: 'user-1',
        verificationType: 'document',
        metadata: {
          case_id: 'case-42',
          molecule_user_id: 'user-1',
          molecule_verification_type: 'document',
        },
        lastErrorCode: undefined,
        lastErrorReason: undefined,
        raw: JSON.parse(body),
      })
    })

    it('normalizes a declined run as requires_input with its reasons', async () => {
      const { headers, body } = signed(
        runCompleted({ ...workflowRun, status: 'declined', reasons: ['document_expired'] }),
      )

      const event = await createProvider().processWebhook(headers, body)

      expect(event).toMatchObject({
        type: 'verification.requires_input',
        lastErrorCode: 'declined',
        lastErrorReason: 'document_expired',
      })
    })

    it('normalizes an abandoned run as canceled', async () => {
      const { headers, body } = signed(runCompleted({ ...workflowRun, status: 'abandoned' }))

      await expect(createProvider().processWebhook(headers, body)).resolves.toMatchObject({
        type: 'verification.canceled',
        lastErrorCode: 'abandoned',
      })
    })

    it('fetches the run when the payload has no matching resource', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...workflowRun, status: 'approved' }))
      mockFetch.mockResolvedValueOnce(json({ ...workflowRun, status: 'approved' }))
      const withoutResource = signed(runCompleted(undefined))
      const otherResource = signed(runCompleted({ ...workflowRun, id: 'run-other' }))

      await expect(
        createProvider().processWebhook(withoutResource.headers, withoutResource.body),
      ).resolves.toMatchObject({ type: 'verification.verified', sessionId: 'workflow_run:run-1' })
      await expect(
        createProvider().processWebhook(otherResource.headers, otherResource.body),
      ).resolves.toMatchObject({ sessionId: 'workflow_run:run-1' })

      expect(call(0).url).toBe(`${EU}/workflow_runs/run-1`)
      expect(call(0).init).toMatchObject({
        method: 'GET',
        headers: { Authorization: `Token token=${API_TOKEN}` },
      })
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('refuses a run that ended in review as unsupported_event, without telemetry', async () => {
      const { headers, body } = signed(runCompleted({ ...workflowRun, status: 'review' }))

      const error = await rejectionOf(createProvider().processWebhook(headers, body))

      expect(error).toBeInstanceOf(OnfidoWebhookError)
      expect(error).toMatchObject({ reason: 'unsupported_event' })
      expect((error as Error).message).toContain('status: processing')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('fetches the check on check.completed and normalizes a clear result', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...check, status: 'complete', result: 'clear' }))
      const { headers, body } = signed(checkEvent('check.completed'))

      const event = await createProvider().processWebhook(headers, body)

      expect(call(0).url).toBe(`${EU}/checks/chk-1`)
      expect(event).toMatchObject({
        type: 'verification.verified',
        sessionId: 'check:chk-1',
        userId: 'user-1',
        verificationType: 'document',
        metadata: { molecule_user_id: 'user-1', molecule_verification_type: 'document' },
      })
    })

    it('normalizes a consider check as requires_input', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...check, status: 'complete', result: 'consider' }))
      const { headers, body } = signed(checkEvent('check.completed'))

      await expect(createProvider().processWebhook(headers, body)).resolves.toMatchObject({
        type: 'verification.requires_input',
        lastErrorCode: 'consider',
      })
    })

    it('normalizes check.withdrawn as canceled', async () => {
      mockFetch.mockResolvedValueOnce(json({ ...check, status: 'withdrawn' }))
      const { headers, body } = signed(checkEvent('check.withdrawn'))

      await expect(createProvider().processWebhook(headers, body)).resolves.toMatchObject({
        type: 'verification.canceled',
        sessionId: 'check:chk-1',
      })
    })

    it('refuses other events as unsupported_event without a request', async () => {
      const { headers, body } = signed(checkEvent('check.started'))

      await expect(createProvider().processWebhook(headers, body)).rejects.toMatchObject({
        name: 'OnfidoWebhookError',
        reason: 'unsupported_event',
        message: 'Onfido webhook event not supported: check.started',
      })
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('accepts a Buffer body and a case-insensitive, array-valued header', async () => {
      const { body } = signed(runCompleted({ ...workflowRun, status: 'approved' }))
      const raw = Buffer.from(body, 'utf8')

      const event = await createProvider().processWebhook({ 'X-SHA2-Signature': [sign(raw)] }, raw)

      expect(event.type).toBe('verification.verified')
    })

    it.each<[string, Record<string, string>, string, string]>([
      ['a missing signature', {}, 'signature_missing', 'OnfidoWebhookSignatureMissing'],
      [
        'a malformed signature',
        { 'x-sha2-signature': 'not-hex' },
        'signature_malformed',
        'OnfidoWebhookSignatureMalformed',
      ],
      [
        'a signature from another token',
        { 'x-sha2-signature': sign('{}', 'attacker') },
        'signature_mismatch',
        'OnfidoWebhookSignatureMismatch',
      ],
    ])('rejects %s and reports it', async (_label, headers, reason, telemetryName) => {
      const error = await rejectionOf(createProvider().processWebhook(headers, '{}'))

      expect(error).toBeInstanceOf(OnfidoWebhookError)
      expect(error).toMatchObject({ reason })
      expect((error as Error).message).not.toContain(WEBHOOK_TOKEN)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'processWebhook',
        error: { name: telemetryName },
      })
    })

    it('rejects a tampered body', async () => {
      const { headers, body } = signed(runCompleted({ ...workflowRun, status: 'declined' }))

      await expect(
        createProvider().processWebhook(headers, body.replace('declined', 'approved')),
      ).rejects.toMatchObject({ reason: 'signature_mismatch' })
    })

    it.each([
      ['invalid JSON', '{not json', 'Onfido webhook payload is not valid JSON'],
      ['no payload object', '{"event":"x"}', 'missing payload.action'],
      ['an array', '[1,2]', 'missing payload.action'],
      [
        'no object id',
        '{"payload":{"action":"workflow_run.completed","object":{}}}',
        'missing payload.action',
      ],
    ])('rejects a signed body with %s as invalid_payload', async (_label, body, message) => {
      const error = await rejectionOf(
        createProvider().processWebhook({ 'x-sha2-signature': sign(body) }, body),
      )

      expect(error).toMatchObject({ name: 'OnfidoWebhookError', reason: 'invalid_payload' })
      expect((error as Error).message).toContain(message)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'processWebhook',
        error: { name: 'OnfidoWebhookInvalidPayload' },
      })
    })

    it('throws a tagged config.notConfigured error when ONFIDO_WEBHOOK_TOKEN is missing', async () => {
      delete process.env.ONFIDO_WEBHOOK_TOKEN
      const { headers, body } = signed(runCompleted({ ...workflowRun, status: 'approved' }))

      const error = await rejectionOf(createProvider().processWebhook(headers, body))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/ONFIDO_WEBHOOK_TOKEN/)
    })

    it('uses the webhookToken option over ONFIDO_WEBHOOK_TOKEN', async () => {
      delete process.env.ONFIDO_WEBHOOK_TOKEN
      const { headers, body } = signed(
        runCompleted({ ...workflowRun, status: 'approved' }),
        'option-token',
      )

      await expect(
        createProvider({ webhookToken: 'option-token' }).processWebhook(headers, body),
      ).resolves.toMatchObject({ type: 'verification.verified' })
    })

    it('reports a failed check fetch under processWebhook', async () => {
      mockFetch.mockResolvedValueOnce(json({ error: { type: 'authorization_error' } }, 401))
      const { headers, body } = signed(checkEvent('check.completed'))

      await expect(createProvider().processWebhook(headers, body)).rejects.toBeInstanceOf(
        OnfidoApiError,
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'kyc-onfido',
        operation: 'processWebhook',
        error: { name: 'OnfidoHttp401' },
        detail: 'authorization_error',
      })
    })
  })

  describe('exported provider', () => {
    it('implements every KycProvider method', () => {
      expect(typeof provider.createVerificationSession).toBe('function')
      expect(typeof provider.getVerificationStatus).toBe('function')
      expect(typeof provider.cancelVerificationSession).toBe('function')
      expect(typeof provider.processWebhook).toBe('function')
    })

    it('reads the environment at call time, not import time', async () => {
      process.env.ONFIDO_API_TOKEN = 'api_live.' + 'set-after-import'
      process.env.ONFIDO_REGION = 'us'
      mockFetch.mockResolvedValueOnce(json(workflowRun))

      await provider.getVerificationStatus('workflow_run:run-1')

      expect(call(0).url).toBe('https://api.us.onfido.com/v3.6/workflow_runs/run-1')
      expect(call(0).init.headers).toMatchObject({
        Authorization: 'Token token=api_live.' + 'set-after-import',
      })
    })
  })
})

describe('secret definitions', () => {
  it('registers every Onfido secret in @molecule/api-secrets on import', async () => {
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    const { kycOnfidoSecretDefinitions } = await import('../index.js')

    expect(kycOnfidoSecretDefinitions.map((definition) => definition.key)).toEqual([
      'ONFIDO_API_TOKEN',
      'ONFIDO_WEBHOOK_TOKEN',
      'ONFIDO_WORKFLOW_ID',
      'ONFIDO_REGION',
      'ONFIDO_BASE_URL',
    ])
    expect(getSecretDefinition('ONFIDO_API_TOKEN')).toMatchObject({ required: true })
    for (const key of ['ONFIDO_WEBHOOK_TOKEN', 'ONFIDO_WORKFLOW_ID', 'ONFIDO_REGION']) {
      expect(getSecretDefinition(key)).toMatchObject({ required: false })
    }
    for (const definition of kycOnfidoSecretDefinitions) {
      expect(definition.description).toMatch(/^Onfido .+ — .+/)
      expect(definition.helpUrl).toMatch(/^https:\/\//)
    }
  })
})
