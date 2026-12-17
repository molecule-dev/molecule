/**
 * Tests for the DocuSign e-signature provider: envelope creation for every
 * document form, status normalization, void, signed-document download,
 * authentication (access token and JWT Grant), configuration errors, vendor
 * errors, and failure telemetry. `fetch` is mocked — no network calls.
 *
 * @module
 */

import { generateKeyPairSync, verify } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as DocuSign from '../index.js'

const { trackBondFailure, logger } = vi.hoisted(() => ({
  trackBondFailure: vi.fn(),
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => logger,
}))

const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const ACCOUNT_ID = 'acct-123'
const ENVELOPES_URL = `https://demo.docusign.net/restapi/v2.1/accounts/${ACCOUNT_ID}/envelopes`

const { privateKey: PRIVATE_KEY, publicKey: PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

/**
 * Builds a JSON response.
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
 * Reads one recorded fetch call.
 * @param index - Call index.
 * @returns URL, init, headers and the body text.
 */
const callAt = (
  index: number,
): { url: string; init: RequestInit | undefined; headers: Headers; body: string } => {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: typeof init?.body === 'string' ? init.body : '',
  }
}

/**
 * Parses the JSON body of one recorded fetch call.
 * @param index - Call index.
 * @returns The parsed body.
 */
const jsonBodyAt = (index: number): Record<string, unknown> =>
  JSON.parse(callAt(index).body) as Record<string, unknown>

/**
 * Decodes one base64url JWT segment.
 * @param segment - The segment.
 * @returns The parsed JSON.
 */
const decodeJwtSegment = (segment: string): Record<string, unknown> =>
  JSON.parse(Buffer.from(segment, 'base64url').toString('utf8')) as Record<string, unknown>

/**
 * Imports a fresh copy of the package (fresh token cache).
 * @returns The package exports.
 */
const load = async (): Promise<typeof DocuSign> => import('../index.js')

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

const tokenResponse = (token = 'jwt-token', expiresIn = 3600): Response =>
  jsonResponse(200, { access_token: token, token_type: 'Bearer', expires_in: expiresIn })

const ENV_KEYS = [
  'DOCUSIGN_ACCOUNT_ID',
  'DOCUSIGN_ACCESS_TOKEN',
  'DOCUSIGN_INTEGRATION_KEY',
  'DOCUSIGN_USER_ID',
  'DOCUSIGN_PRIVATE_KEY',
  'DOCUSIGN_WEBHOOK_SECRET',
  'DOCUSIGN_BASE_URL',
] as const

describe('DocuSign provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.resetModules()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.DOCUSIGN_ACCOUNT_ID = ACCOUNT_ID
    process.env.DOCUSIGN_ACCESS_TOKEN = 'static-token'
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('exports', () => {
    it('exposes a complete EsignProvider wired to the named functions', async () => {
      const mod = await load()
      expect(Object.keys(mod.provider).sort()).toEqual([
        'cancelSignatureRequest',
        'createSignatureRequest',
        'getSignatureRequest',
        'getSignedDocument',
        'processWebhook',
      ])
      expect(mod.provider.createSignatureRequest).toBe(mod.createSignatureRequest)
      expect(mod.provider.getSignatureRequest).toBe(mod.getSignatureRequest)
      expect(mod.provider.cancelSignatureRequest).toBe(mod.cancelSignatureRequest)
      expect(mod.provider.getSignedDocument).toBe(mod.getSignedDocument)
      expect(mod.provider.processWebhook).toBe(mod.processWebhook)
    })

    it('exports the default base URL and OAuth hosts', async () => {
      const mod = await load()
      expect(mod.DOCUSIGN_DEFAULT_BASE_URL).toBe('https://demo.docusign.net/restapi')
      expect(mod.DOCUSIGN_DEMO_OAUTH_HOST).toBe('account-d.docusign.com')
      expect(mod.DOCUSIGN_PRODUCTION_OAUTH_HOST).toBe('account.docusign.com')
      expect(mod.DOCUSIGN_MAX_DOCUMENT_BYTES).toBe(25 * 1024 * 1024)
    })

    it('registers every DocuSign secret with the secrets registry', async () => {
      const mod = await load()
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      expect(mod.esignDocusignSecretDefinitions.map((d) => d.key)).toEqual([
        'DOCUSIGN_ACCOUNT_ID',
        'DOCUSIGN_ACCESS_TOKEN',
        'DOCUSIGN_INTEGRATION_KEY',
        'DOCUSIGN_USER_ID',
        'DOCUSIGN_PRIVATE_KEY',
        'DOCUSIGN_WEBHOOK_SECRET',
        'DOCUSIGN_BASE_URL',
      ])
      for (const definition of mod.esignDocusignSecretDefinitions) {
        expect(definition.description).toMatch(/^DocuSign .+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
      const required = mod.esignDocusignSecretDefinitions
        .filter((d) => d.required)
        .map((d) => d.key)
      expect(required).toEqual(['DOCUSIGN_ACCOUNT_ID', 'DOCUSIGN_WEBHOOK_SECRET'])
    })
  })

  describe('createSignatureRequest', () => {
    it('sends a Buffer document inline with Bearer auth, signers in parallel and CCs after them', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(201, { envelopeId: 'env-1', status: 'sent', uri: '/envelopes/env-1' }),
      )
      const { createSignatureRequest } = await load()

      const result = await createSignatureRequest({
        title: 'Lease Agreement',
        message: 'Please sign by Friday.',
        signers: [
          { name: 'Alice', email: 'alice@example.com', role: 'Tenant' },
          { name: 'Bob', email: 'bob@example.com' },
        ],
        ccs: ['legal@example.com'],
        document: Buffer.from('PDF-bytes'),
      })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers } = callAt(0)
      expect(url).toBe(ENVELOPES_URL)
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(headers.get('authorization')).toBe('Bearer static-token')
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('accept')).toBe('application/json')
      expect(jsonBodyAt(0)).toEqual({
        emailSubject: 'Lease Agreement',
        emailBlurb: 'Please sign by Friday.',
        status: 'sent',
        documents: [
          {
            documentId: '1',
            name: 'document.pdf',
            fileExtension: 'pdf',
            documentBase64: Buffer.from('PDF-bytes').toString('base64'),
          },
        ],
        recipients: {
          signers: [
            {
              email: 'alice@example.com',
              name: 'Alice',
              recipientId: '1',
              routingOrder: '1',
              roleName: 'Tenant',
            },
            { email: 'bob@example.com', name: 'Bob', recipientId: '2', routingOrder: '1' },
          ],
          carbonCopies: [
            {
              email: 'legal@example.com',
              name: 'legal@example.com',
              recipientId: '3',
              routingOrder: '2',
            },
          ],
        },
      })
      expect(result).toEqual({
        id: 'env-1',
        status: 'awaiting_signatures',
        signers: [
          { name: 'Alice', email: 'alice@example.com', role: 'Tenant', status: 'pending' },
          { name: 'Bob', email: 'bob@example.com', status: 'pending' },
        ],
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('omits the blurb and CCs when absent and cuts the subject to 100 characters', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { envelopeId: 'env-2', status: 'sent' }))
      const { createSignatureRequest } = await load()

      await createSignatureRequest({
        title: 'x'.repeat(150),
        signers: [{ name: 'Alice', email: 'alice@example.com' }],
        document: Buffer.from('PDF'),
      })

      const body = jsonBodyAt(0)
      expect(body.emailSubject).toBe('x'.repeat(100))
      expect(body).not.toHaveProperty('emailBlurb')
      expect(body.recipients).not.toHaveProperty('carbonCopies')
    })

    it('downloads a { url } document and sends it inline under its filename', async () => {
      mockFetch
        .mockResolvedValueOnce(new Response(Buffer.from('DOCX-bytes'), { status: 200 }))
        .mockResolvedValueOnce(jsonResponse(201, { envelopeId: 'env-3', status: 'sent' }))
      const { createSignatureRequest } = await load()

      await createSignatureRequest({
        title: 'NDA',
        signers: [{ name: 'Alice', email: 'alice@example.com' }],
        document: { url: 'https://files.example.com/nda?sig=abc', filename: 'NDA.DOCX' },
      })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const download = callAt(0)
      expect(download.url).toBe('https://files.example.com/nda?sig=abc')
      expect(download.init?.redirect).toBe('error')
      expect(download.headers.get('authorization')).toBeNull()
      expect(callAt(1).url).toBe(ENVELOPES_URL)
      expect(jsonBodyAt(1).documents).toEqual([
        {
          documentId: '1',
          name: 'NDA.DOCX',
          fileExtension: 'docx',
          documentBase64: Buffer.from('DOCX-bytes').toString('base64'),
        },
      ])
    })

    it('names a { url } document after its decoded path segment, defaulting to pdf', async () => {
      mockFetch
        .mockResolvedValueOnce(new Response('PDF', { status: 200 }))
        .mockResolvedValueOnce(jsonResponse(201, { envelopeId: 'env-4', status: 'sent' }))
        .mockResolvedValueOnce(new Response('PDF', { status: 200 }))
        .mockResolvedValueOnce(jsonResponse(201, { envelopeId: 'env-5', status: 'sent' }))
      const { createSignatureRequest } = await load()
      const base = { title: 'Doc', signers: [{ name: 'A', email: 'a@example.com' }] }

      await createSignatureRequest({
        ...base,
        document: { url: 'https://files.example.com/leases/My%20Lease.pdf?X-Amz-Signature=s' },
      })
      await createSignatureRequest({ ...base, document: { url: 'https://files.example.com/' } })

      const documentOf = (index: number): unknown => (jsonBodyAt(index).documents as unknown[])[0]
      expect(documentOf(1)).toMatchObject({ name: 'My Lease.pdf', fileExtension: 'pdf' })
      expect(documentOf(3)).toMatchObject({ name: 'document.pdf', fileExtension: 'pdf' })
    })

    it.each([
      ['http://files.example.com/a.pdf'],
      ['ftp://files.example.com/a.pdf'],
      ['not a url'],
      ['https://' + 'user:pass' + '@files.example.com/a.pdf'],
      ['https://localhost/a.pdf'],
      ['https://storage.localhost/a.pdf'],
      ['https://127.0.0.1/a.pdf'],
      ['https://2130706433/a.pdf'],
      ['https://10.1.2.3/a.pdf'],
      ['https://172.20.0.1/a.pdf'],
      ['https://192.168.1.10/a.pdf'],
      ['https://169.254.169.254/latest/meta-data'],
      ['https://[::1]/a.pdf'],
      ['https://[fd00::1]/a.pdf'],
      ['https://[::ffff:127.0.0.1]/a.pdf'],
    ])('refuses to download %s', async (url) => {
      const { createSignatureRequest, DocuSignDocumentUrlError } = await load()

      const error = await rejectionOf(
        createSignatureRequest({
          title: 'Doc',
          signers: [{ name: 'A', email: 'a@example.com' }],
          document: { url },
        }),
      )

      expect(error).toBeInstanceOf(DocuSignDocumentUrlError)
      expect((error as Error).message).not.toContain(url)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reports a failed download without echoing the pre-signed URL', async () => {
      mockFetch.mockResolvedValueOnce(new Response('denied', { status: 403 }))
      const { createSignatureRequest, DocuSignDocumentUrlError } = await load()

      const error = await rejectionOf(
        createSignatureRequest({
          title: 'Doc',
          signers: [{ name: 'A', email: 'a@example.com' }],
          document: { url: 'https://files.example.com/a.pdf?X-Amz-Signature=secret' },
        }),
      )

      expect(error).toBeInstanceOf(DocuSignDocumentUrlError)
      expect((error as Error).message).toBe(
        'Could not download the DocuSign document URL (HTTP 403).',
      )
      expect((error as Error).message).not.toContain('secret')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'createSignatureRequest',
        error,
      })
    })

    it('tracks a network failure while downloading a { url } document', async () => {
      const networkError = new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } })
      mockFetch.mockRejectedValueOnce(networkError)
      const { createSignatureRequest } = await load()

      await expect(
        createSignatureRequest({
          title: 'Doc',
          signers: [{ name: 'A', email: 'a@example.com' }],
          document: { url: 'https://files.example.com/a.pdf' },
        }),
      ).rejects.toBe(networkError)

      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'createSignatureRequest',
        error: networkError,
        detail: 'ENOTFOUND',
      })
    })

    it('rejects an oversized document by Content-Length and by streamed size, and an empty one', async () => {
      const { createSignatureRequest, DOCUSIGN_MAX_DOCUMENT_BYTES } = await load()
      const input = (url: string): Parameters<typeof createSignatureRequest>[0] => ({
        title: 'Doc',
        signers: [{ name: 'A', email: 'a@example.com' }],
        document: { url },
      })

      mockFetch.mockResolvedValueOnce(
        new Response('small', {
          status: 200,
          headers: { 'Content-Length': String(DOCUSIGN_MAX_DOCUMENT_BYTES + 1) },
        }),
      )
      await expect(
        createSignatureRequest(input('https://files.example.com/a.pdf')),
      ).rejects.toThrow(/larger than DocuSign's 25 MB limit/)

      const chunk = new Uint8Array(1024 * 1024)
      let sent = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          sent += 1
          if (sent > 30) controller.close()
          else controller.enqueue(chunk)
        },
      })
      mockFetch.mockResolvedValueOnce(new Response(stream, { status: 200 }))
      await expect(
        createSignatureRequest(input('https://files.example.com/b.pdf')),
      ).rejects.toThrow(/larger than DocuSign's 25 MB limit/)
      expect(sent).toBeLessThan(30)

      mockFetch.mockResolvedValueOnce(new Response('', { status: 200 }))
      await expect(
        createSignatureRequest(input('https://files.example.com/c.pdf')),
      ).rejects.toThrow('The DocuSign document URL returned an empty file.')
      // None of the three ever reached DocuSign.
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('sends a template document as a composite template with prefill tabs on every role', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { envelopeId: 'env-6', status: 'sent' }))
      const { createSignatureRequest } = await load()

      const result = await createSignatureRequest({
        title: 'Onboarding',
        message: 'Welcome aboard',
        signers: [
          { name: 'Alice', email: 'alice@example.com', role: 'Employee' },
          { name: 'Carol', email: 'carol@example.com' },
        ],
        ccs: ['hr@example.com'],
        document: {
          templateId: 'tpl-onboarding',
          prefill: { salary: 100000, fullTime: true, remote: false, managerName: 'Carol' },
        },
      })

      const tabs = {
        textTabs: [
          { tabLabel: 'salary', value: '100000' },
          { tabLabel: 'managerName', value: 'Carol' },
        ],
        checkboxTabs: [
          { tabLabel: 'fullTime', selected: 'true' },
          { tabLabel: 'remote', selected: 'false' },
        ],
      }
      expect(callAt(0).url).toBe(ENVELOPES_URL)
      expect(jsonBodyAt(0)).toEqual({
        emailSubject: 'Onboarding',
        emailBlurb: 'Welcome aboard',
        status: 'sent',
        compositeTemplates: [
          {
            compositeTemplateId: '1',
            serverTemplates: [{ sequence: '1', templateId: 'tpl-onboarding' }],
            inlineTemplates: [
              {
                sequence: '2',
                recipients: {
                  signers: [
                    {
                      email: 'alice@example.com',
                      name: 'Alice',
                      roleName: 'Employee',
                      recipientId: '1',
                      tabs,
                    },
                    {
                      email: 'carol@example.com',
                      name: 'Carol',
                      roleName: 'Signer 2',
                      recipientId: '2',
                      tabs,
                    },
                  ],
                  carbonCopies: [
                    {
                      email: 'hr@example.com',
                      name: 'hr@example.com',
                      recipientId: '3',
                      routingOrder: '3',
                    },
                  ],
                },
              },
            ],
          },
        ],
      })
      expect(result.signers).toEqual([
        { name: 'Alice', email: 'alice@example.com', role: 'Employee', status: 'pending' },
        { name: 'Carol', email: 'carol@example.com', role: 'Signer 2', status: 'pending' },
      ])
    })

    it('sends no tabs for a template without prefill', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { envelopeId: 'env-7', status: 'sent' }))
      const { createSignatureRequest } = await load()

      await createSignatureRequest({
        title: 'Plain',
        signers: [{ name: 'Alice', email: 'alice@example.com' }],
        document: { templateId: 'tpl-plain', prefill: {} },
      })

      const composite = (jsonBodyAt(0).compositeTemplates as Array<Record<string, unknown>>)[0]
      const inline = (composite?.inlineTemplates as Array<Record<string, unknown>>)[0]
      const recipients = inline?.recipients as Record<string, unknown>
      expect(recipients.signers).toEqual([
        { email: 'alice@example.com', name: 'Alice', roleName: 'Signer 1', recipientId: '1' },
      ])
      expect(recipients).not.toHaveProperty('carbonCopies')
    })

    it('refuses an empty signer list before calling DocuSign', async () => {
      const { createSignatureRequest } = await load()

      await expect(
        createSignatureRequest({ title: 'Doc', signers: [], document: Buffer.from('PDF') }),
      ).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws when DocuSign answers 2xx without an envelopeId', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(201, { status: 'sent' }))
      const { createSignatureRequest } = await load()

      await expect(
        createSignatureRequest({
          title: 'Doc',
          signers: [{ name: 'A', email: 'a@example.com' }],
          document: Buffer.from('PDF'),
        }),
      ).rejects.toThrow('DocuSign did not return an envelopeId for the new envelope.')
    })

    it('maps a DocuSign 400 to DocuSignApiError and tracks it', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          errorCode: 'INVALID_EMAIL_ADDRESS_FOR_RECIPIENT',
          message: 'The email address for the recipient is invalid.',
        }),
      )
      const { createSignatureRequest, DocuSignApiError } = await load()

      const error = await rejectionOf(
        createSignatureRequest({
          title: 'Doc',
          signers: [{ name: 'A', email: 'not-an-email' }],
          document: Buffer.from('PDF'),
        }),
      )

      expect(error).toBeInstanceOf(DocuSignApiError)
      expect(error).toMatchObject({
        name: 'DocuSignApiError',
        status: 400,
        code: 'INVALID_EMAIL_ADDRESS_FOR_RECIPIENT',
        message:
          'DocuSign API error 400 (INVALID_EMAIL_ADDRESS_FOR_RECIPIENT): The email address for the recipient is invalid.',
      })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'createSignatureRequest',
        error: { name: 'DocuSignHttp400' },
        detail: 'INVALID_EMAIL_ADDRESS_FOR_RECIPIENT',
      })
      expect(logger.error).toHaveBeenCalled()
    })
  })

  describe('getSignatureRequest', () => {
    it('GETs the envelope with recipients and normalizes a completed envelope', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          envelopeId: 'env/1',
          status: 'completed',
          completedDateTime: '2026-01-15T18:22:33.1230000Z',
          recipients: {
            signers: [
              {
                recipientId: '1',
                email: 'alice@example.com',
                name: 'Alice',
                roleName: 'Tenant',
                status: 'completed',
                signedDateTime: '2026-01-15T18:20:00.4560000Z',
              },
              {
                recipientId: '2',
                email: 'bob@example.com',
                name: 'Bob',
                status: 'completed',
                signedDateTime: '2026-01-15T18:22:30.0000000Z',
              },
            ],
          },
        }),
      )
      const { getSignatureRequest } = await load()

      const result = await getSignatureRequest('env/1')

      const { url, init, headers } = callAt(0)
      expect(url).toBe(`${ENVELOPES_URL}/env%2F1?include=recipients`)
      expect(init?.method).toBe('GET')
      expect(init).not.toHaveProperty('body')
      expect(headers.get('content-type')).toBeNull()
      expect(headers.get('authorization')).toBe('Bearer static-token')
      expect(result).toEqual({
        id: 'env/1',
        status: 'signed',
        signedAt: '2026-01-15T18:22:33.123Z',
        signers: [
          {
            name: 'Alice',
            email: 'alice@example.com',
            role: 'Tenant',
            status: 'signed',
            signedAt: '2026-01-15T18:20:00.456Z',
          },
          {
            name: 'Bob',
            email: 'bob@example.com',
            status: 'signed',
            signedAt: '2026-01-15T18:22:30.000Z',
          },
        ],
      })
    })

    it('falls back to the latest signer signedAt when completedDateTime is missing', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, {
          envelopeId: 'env-1',
          status: 'completed',
          recipients: {
            signers: [
              {
                email: 'a@example.com',
                name: 'A',
                status: 'signed',
                signedDateTime: '2026-01-02T00:00:00Z',
              },
              {
                email: 'b@example.com',
                name: 'B',
                status: 'signed',
                signedDateTime: '2026-01-03T00:00:00Z',
              },
            ],
          },
        }),
      )
      const { getSignatureRequest } = await load()

      expect((await getSignatureRequest('env-1')).signedAt).toBe('2026-01-03T00:00:00.000Z')
    })

    it.each([
      ['sent', undefined, 'awaiting_signatures', 'pending'],
      ['delivered', undefined, 'awaiting_signatures', 'pending'],
      ['declined', undefined, 'declined', 'pending'],
      ['voided', 'Envelope has expired.', 'expired', 'expired'],
      ['voided', 'Duplicate request', 'cancelled', 'pending'],
      ['deleted', undefined, 'cancelled', 'pending'],
    ])(
      'maps envelope status %s (voidedReason %s) to %s',
      async (status, voidedReason, expected, pendingSigner) => {
        mockFetch.mockResolvedValueOnce(
          jsonResponse(200, {
            envelopeId: 'env-1',
            status,
            ...(voidedReason ? { voidedReason } : {}),
            recipients: {
              signers: [
                { email: 'a@example.com', name: 'A', status: 'sent' },
                {
                  email: 'b@example.com',
                  name: 'B',
                  status: 'declined',
                  declinedDateTime: '2026-01-02T00:00:00Z',
                },
              ],
            },
          }),
        )
        const { getSignatureRequest } = await load()

        const result = await getSignatureRequest('env-1')

        expect(result.status).toBe(expected)
        expect(result.signedAt).toBeUndefined()
        expect(result.signers.map((s) => s.status)).toEqual([pendingSigner, 'declined'])
      },
    )

    it('tolerates a sparse envelope and keeps the requested id', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, { recipients: { signers: [null, { status: 7 }] } }),
      )
      const { getSignatureRequest } = await load()

      expect(await getSignatureRequest('env-9')).toEqual({
        id: 'env-9',
        status: 'awaiting_signatures',
        signers: [{ name: '', email: '', status: 'pending' }],
      })
    })

    it('throws an untagged DocuSignApiError on 404 and tracks it', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, {
          errorCode: 'ENVELOPE_DOES_NOT_EXIST',
          message: 'The envelope specified either does not exist or you have no rights to it.',
        }),
      )
      const { getSignatureRequest, DocuSignApiError } = await load()

      const error = await rejectionOf(getSignatureRequest('missing'))

      expect(error).toBeInstanceOf(DocuSignApiError)
      expect(error).toMatchObject({ status: 404, code: 'ENVELOPE_DOES_NOT_EXIST' })
      expect(error).toMatchObject({
        body: {
          errorCode: 'ENVELOPE_DOES_NOT_EXIST',
          message: 'The envelope specified either does not exist or you have no rights to it.',
        },
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'getSignatureRequest',
        error: { name: 'DocuSignHttp404' },
        detail: 'ENVELOPE_DOES_NOT_EXIST',
      })
    })

    it('uses the raw text of a non-JSON 5xx body in the message', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>Bad Gateway</html>', { status: 502 }))
      const { getSignatureRequest, DocuSignApiError } = await load()

      const error = await rejectionOf(getSignatureRequest('env-1'))

      expect(error).toBeInstanceOf(DocuSignApiError)
      expect((error as Error).message).toBe('DocuSign API error 502: <html>Bad Gateway</html>')
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'getSignatureRequest',
        error: { name: 'DocuSignHttp502' },
      })
    })

    it('rethrows a network failure and tracks it with the error code', async () => {
      const networkError = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } })
      mockFetch.mockRejectedValueOnce(networkError)
      const { getSignatureRequest } = await load()

      await expect(getSignatureRequest('env-1')).rejects.toBe(networkError)

      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'getSignatureRequest',
        error: networkError,
        detail: 'ECONNRESET',
      })
    })
  })

  describe('cancelSignatureRequest', () => {
    it('voids the envelope with a reason', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1' }))
      const { cancelSignatureRequest } = await load()

      await expect(cancelSignatureRequest('env-1')).resolves.toBeUndefined()

      const { url, init } = callAt(0)
      expect(url).toBe(`${ENVELOPES_URL}/env-1`)
      expect(init?.method).toBe('PUT')
      expect(jsonBodyAt(0)).toEqual({ status: 'voided', voidedReason: 'Cancelled by the sender.' })
    })

    it('throws when DocuSign refuses to void a completed envelope', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          errorCode: 'ENVELOPE_CANNOT_VOID_INVALID_STATE',
          message: 'Only envelopes in the Sent or Delivered states may be voided.',
        }),
      )
      const { cancelSignatureRequest, DocuSignApiError } = await load()

      const error = await rejectionOf(cancelSignatureRequest('env-1'))

      expect(error).toBeInstanceOf(DocuSignApiError)
      expect(error).toMatchObject({ code: 'ENVELOPE_CANNOT_VOID_INVALID_STATE' })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'cancelSignatureRequest' }),
      )
    })
  })

  describe('getSignedDocument', () => {
    it('downloads the combined PDF', async () => {
      const pdf = Buffer.from('%PDF-1.7 signed')
      mockFetch.mockResolvedValueOnce(
        new Response(pdf, { status: 200, headers: { 'Content-Type': 'application/pdf' } }),
      )
      const { getSignedDocument } = await load()

      const result = await getSignedDocument('env-1')

      const { url, init, headers } = callAt(0)
      expect(url).toBe(`${ENVELOPES_URL}/env-1/documents/combined`)
      expect(init?.method).toBe('GET')
      expect(headers.get('accept')).toBe('application/pdf')
      expect(Buffer.isBuffer(result)).toBe(true)
      expect(result.equals(pdf)).toBe(true)
    })

    it('throws and tracks a 5xx', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(503, { errorCode: 'SERVICE_UNAVAILABLE', message: 'Try again later.' }),
      )
      const { getSignedDocument, DocuSignApiError } = await load()

      await expect(getSignedDocument('env-1')).rejects.toBeInstanceOf(DocuSignApiError)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'getSignedDocument',
        error: { name: 'DocuSignHttp503' },
        detail: 'SERVICE_UNAVAILABLE',
      })
    })
  })

  describe('configuration', () => {
    it('throws config.notConfigured for a missing DOCUSIGN_ACCOUNT_ID before calling DocuSign', async () => {
      delete process.env.DOCUSIGN_ACCOUNT_ID
      const { getSignatureRequest } = await load()

      const error = await rejectionOf(getSignatureRequest('env-1'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('DOCUSIGN_ACCOUNT_ID is not set')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ bond: 'esign-docusign', operation: 'getSignatureRequest' }),
      )
    })

    it('names DOCUSIGN_ACCESS_TOKEN when no authentication is configured', async () => {
      delete process.env.DOCUSIGN_ACCESS_TOKEN
      const { getSignatureRequest } = await load()

      const error = await rejectionOf(getSignatureRequest('env-1'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('DOCUSIGN_ACCESS_TOKEN is not set')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      [{ DOCUSIGN_INTEGRATION_KEY: 'ik' }, 'DOCUSIGN_USER_ID'],
      [{ DOCUSIGN_USER_ID: 'user' }, 'DOCUSIGN_INTEGRATION_KEY'],
      [{ DOCUSIGN_INTEGRATION_KEY: 'ik', DOCUSIGN_USER_ID: 'user' }, 'DOCUSIGN_PRIVATE_KEY'],
    ])('names the missing JWT Grant key for a partial configuration %o', async (env, missing) => {
      delete process.env.DOCUSIGN_ACCESS_TOKEN
      Object.assign(process.env, env)
      const { getSignatureRequest } = await load()

      const error = await rejectionOf(getSignatureRequest('env-1'))

      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain(`${missing} is not set`)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads configuration lazily at call time, not at import', async () => {
      delete process.env.DOCUSIGN_ACCOUNT_ID
      const { getSignatureRequest } = await load()
      process.env.DOCUSIGN_ACCOUNT_ID = 'late-acct'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))

      await getSignatureRequest('env-1')

      expect(callAt(0).url).toBe(
        'https://demo.docusign.net/restapi/v2.1/accounts/late-acct/envelopes/env-1?include=recipients',
      )
    })

    it.each([
      ['https://na1.docusign.net', 'https://na1.docusign.net/restapi'],
      ['https://na1.docusign.net/restapi/', 'https://na1.docusign.net/restapi'],
      ['https://eu.docusign.net/restapi/v2.1', 'https://eu.docusign.net/restapi'],
      ['http://127.0.0.1:9999/mock', 'http://127.0.0.1:9999/mock/restapi'],
    ])('honors the DOCUSIGN_BASE_URL override %s', async (configured, expected) => {
      process.env.DOCUSIGN_BASE_URL = configured
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')

      expect(callAt(0).url).toBe(
        `${expected}/v2.1/accounts/${ACCOUNT_ID}/envelopes/env-1?include=recipients`,
      )
    })

    it('rejects a DOCUSIGN_BASE_URL that is not an absolute URL', async () => {
      process.env.DOCUSIGN_BASE_URL = 'na1.docusign.net'
      const { getSignatureRequest } = await load()

      await expect(getSignatureRequest('env-1')).rejects.toThrow(
        'DOCUSIGN_BASE_URL must be an absolute URL',
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('JWT Grant authentication', () => {
    beforeEach(() => {
      delete process.env.DOCUSIGN_ACCESS_TOKEN
      process.env.DOCUSIGN_INTEGRATION_KEY = 'integration-key'
      process.env.DOCUSIGN_USER_ID = 'user-guid'
      process.env.DOCUSIGN_PRIVATE_KEY = PRIVATE_KEY
    })

    it('exchanges an RS256 assertion at the demo OAuth host and caches the token', async () => {
      mockFetch
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-2', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')
      await getSignatureRequest('env-2')

      expect(mockFetch).toHaveBeenCalledTimes(3)
      const token = callAt(0)
      expect(token.url).toBe('https://account-d.docusign.com/oauth/token')
      expect(token.init?.method).toBe('POST')
      expect(token.init?.redirect).toBe('error')
      expect(token.headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      const form = new URLSearchParams(token.body)
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')

      const [header = '', payload = '', signature = ''] = (form.get('assertion') ?? '').split('.')
      expect(decodeJwtSegment(header)).toEqual({ alg: 'RS256', typ: 'JWT' })
      const claims = decodeJwtSegment(payload)
      expect(claims).toMatchObject({
        iss: 'integration-key',
        sub: 'user-guid',
        aud: 'account-d.docusign.com',
        scope: 'signature impersonation',
      })
      expect(Number(claims.exp) - Number(claims.iat)).toBe(3600)
      expect(
        verify(
          'sha256',
          Buffer.from(`${header}.${payload}`),
          PUBLIC_KEY,
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true)

      expect(callAt(1).headers.get('authorization')).toBe('Bearer jwt-token')
      expect(callAt(2).headers.get('authorization')).toBe('Bearer jwt-token')
    })

    it('accepts a private key written with literal \\n escapes', async () => {
      process.env.DOCUSIGN_PRIVATE_KEY = PRIVATE_KEY.trim().replace(/\n/g, '\\n')
      mockFetch
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')

      const assertion = new URLSearchParams(callAt(0).body).get('assertion') ?? ''
      const [header = '', payload = '', signature = ''] = assertion.split('.')
      expect(
        verify(
          'sha256',
          Buffer.from(`${header}.${payload}`),
          PUBLIC_KEY,
          Buffer.from(signature, 'base64url'),
        ),
      ).toBe(true)
    })

    it('uses the production OAuth host for a production base URL', async () => {
      process.env.DOCUSIGN_BASE_URL = 'https://na3.docusign.net'
      mockFetch
        .mockResolvedValueOnce(tokenResponse())
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')

      expect(callAt(0).url).toBe('https://account.docusign.com/oauth/token')
      const claims = decodeJwtSegment(
        (new URLSearchParams(callAt(0).body).get('assertion') ?? '').split('.')[1] ?? '',
      )
      expect(claims.aud).toBe('account.docusign.com')
      expect(callAt(1).url).toMatch(/^https:\/\/na3\.docusign\.net\/restapi\/v2\.1\//)
    })

    it('refreshes the token five minutes before it expires', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-06-01T00:00:00Z'))
      mockFetch
        .mockResolvedValueOnce(tokenResponse('token-a'))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
        .mockResolvedValueOnce(tokenResponse('token-b'))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')
      vi.setSystemTime(new Date('2026-06-01T00:54:00Z'))
      await getSignatureRequest('env-1')
      vi.setSystemTime(new Date('2026-06-01T00:55:01Z'))
      await getSignatureRequest('env-1')

      expect(mockFetch).toHaveBeenCalledTimes(5)
      expect(callAt(2).headers.get('authorization')).toBe('Bearer token-a')
      expect(callAt(3).url).toBe('https://account-d.docusign.com/oauth/token')
      expect(callAt(4).headers.get('authorization')).toBe('Bearer token-b')
    })

    it('mints a new token when the JWT Grant configuration changes', async () => {
      mockFetch
        .mockResolvedValueOnce(tokenResponse('token-a'))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
        .mockResolvedValueOnce(tokenResponse('token-b'))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')
      process.env.DOCUSIGN_USER_ID = 'other-user'
      await getSignatureRequest('env-1')

      expect(callAt(2).url).toBe('https://account-d.docusign.com/oauth/token')
      expect(callAt(3).headers.get('authorization')).toBe('Bearer token-b')
    })

    it('shares one token request between concurrent calls', async () => {
      mockFetch.mockImplementation(async (input) =>
        String(input).endsWith('/oauth/token')
          ? tokenResponse()
          : jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }),
      )
      const { getSignatureRequest } = await load()

      await Promise.all([
        getSignatureRequest('a'),
        getSignatureRequest('b'),
        getSignatureRequest('c'),
      ])

      const tokenCalls = mockFetch.mock.calls.filter(([input]) =>
        String(input).endsWith('/oauth/token'),
      )
      expect(tokenCalls).toHaveLength(1)
      expect(mockFetch).toHaveBeenCalledTimes(4)
    })

    it('drops a rejected token and retries the request once with a fresh one', async () => {
      mockFetch
        .mockResolvedValueOnce(tokenResponse('revoked'))
        .mockResolvedValueOnce(
          jsonResponse(401, { errorCode: 'USER_AUTHENTICATION_FAILED', message: 'Expired' }),
        )
        .mockResolvedValueOnce(tokenResponse('fresh'))
        .mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await expect(getSignatureRequest('env-1')).resolves.toMatchObject({ id: 'env-1' })

      expect(mockFetch).toHaveBeenCalledTimes(4)
      expect(callAt(1).headers.get('authorization')).toBe('Bearer revoked')
      expect(callAt(3).headers.get('authorization')).toBe('Bearer fresh')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('does not retry a 401 for a static access token', async () => {
      process.env.DOCUSIGN_ACCESS_TOKEN = 'expired-static'
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, { errorCode: 'USER_AUTHENTICATION_FAILED', message: 'Expired' }),
      )
      const { getSignatureRequest, DocuSignApiError } = await load()

      await expect(getSignatureRequest('env-1')).rejects.toBeInstanceOf(DocuSignApiError)
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(callAt(0).headers.get('authorization')).toBe('Bearer expired-static')
    })

    it('puts the consent URL in a consent_required error and tracks it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(400, { error: 'consent_required' }))
      const { getSignatureRequest, DocuSignApiError } = await load()

      const error = await rejectionOf(getSignatureRequest('env-1'))

      expect(error).toBeInstanceOf(DocuSignApiError)
      expect(error).toMatchObject({ status: 400, code: 'consent_required' })
      expect((error as Error).message).toContain(
        'https://account-d.docusign.com/oauth/auth?response_type=code&scope=signature%20impersonation&client_id=integration-key',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'getSignatureRequest',
        error: { name: 'DocuSignHttp400' },
        detail: 'consent_required',
      })
    })

    it('surfaces other token errors with the OAuth description', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          error: 'invalid_grant',
          error_description: 'no_valid_keys_or_signatures',
        }),
      )
      const { getSignatureRequest } = await load()

      await expect(getSignatureRequest('env-1')).rejects.toThrow(
        'DocuSign API error 400 (invalid_grant): no_valid_keys_or_signatures',
      )
    })

    it('rejects a token response without an access_token', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { token_type: 'Bearer' }))
      const { getSignatureRequest } = await load()

      await expect(getSignatureRequest('env-1')).rejects.toThrow(
        'DocuSign token response did not include an access_token.',
      )
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('names DOCUSIGN_PRIVATE_KEY when the key is not a usable RSA key', async () => {
      process.env.DOCUSIGN_PRIVATE_KEY = 'not-a-pem-key'
      const { getSignatureRequest } = await load()

      const error = await rejectionOf(getSignatureRequest('env-1'))

      expect((error as Error).message).toMatch(
        /^DOCUSIGN_PRIVATE_KEY is not a valid PEM RSA private key/,
      )
      expect((error as Error).message).not.toContain('not-a-pem-key')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('prefers DOCUSIGN_ACCESS_TOKEN over JWT Grant when both are set', async () => {
      process.env.DOCUSIGN_ACCESS_TOKEN = 'static-token'
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { envelopeId: 'env-1', status: 'sent' }))
      const { getSignatureRequest } = await load()

      await getSignatureRequest('env-1')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(callAt(0).headers.get('authorization')).toBe('Bearer static-token')
    })
  })

  describe('docusignRequest', () => {
    it('serves endpoints outside the core interface and tracks under the given operation', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(201, { url: 'https://demo.docusign.net/Signing/abc' }))
        .mockResolvedValueOnce(jsonResponse(500, { errorCode: 'UNSPECIFIED_ERROR', message: 'x' }))
      const { docusignRequest } = await load()

      const response = await docusignRequest({
        method: 'POST',
        path: '/envelopes/env-1/views/recipient',
        body: { returnUrl: 'https://app.example.com/done' },
      })
      await expect(response.json()).resolves.toEqual({
        url: 'https://demo.docusign.net/Signing/abc',
      })
      expect(callAt(0).url).toBe(`${ENVELOPES_URL}/env-1/views/recipient`)

      await expect(
        docusignRequest({ method: 'DELETE', path: '/envelopes/env-1/locks' }),
      ).rejects.toThrow('DocuSign API error 500 (UNSPECIFIED_ERROR): x')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'esign-docusign',
        operation: 'request',
        error: { name: 'DocuSignHttp500' },
        detail: 'UNSPECIFIED_ERROR',
      })
    })
  })

  describe('toIsoTimestamp', () => {
    it('normalizes DocuSign timestamps and rejects garbage', async () => {
      const { toIsoTimestamp } = await load()
      expect(toIsoTimestamp('2026-01-15T18:22:33.1234567Z')).toBe('2026-01-15T18:22:33.123Z')
      expect(toIsoTimestamp('2026-01-15T18:22:33Z')).toBe('2026-01-15T18:22:33.000Z')
      expect(toIsoTimestamp('not a date')).toBeUndefined()
      expect(toIsoTimestamp(undefined)).toBeUndefined()
      expect(toIsoTimestamp('')).toBeUndefined()
    })
  })
})
