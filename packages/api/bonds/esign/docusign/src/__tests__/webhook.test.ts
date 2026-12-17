/**
 * Tests for DocuSign Connect webhook verification (HMAC-SHA256 over the raw
 * body, `X-DocuSign-Signature-N`) and event normalization.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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

const SECRET = 'connect-hmac-secret'

/**
 * Signs a body the way DocuSign Connect does.
 * @param body - The raw body.
 * @param secret - The Connect key.
 * @returns The base64 HMAC-SHA256 digest.
 */
const sign = (body: string, secret = SECRET): string =>
  createHmac('sha256', secret).update(body).digest('base64')

/**
 * Builds a Connect JSON (SIM) payload.
 * @param event - The Connect event name.
 * @param data - Extra `data` fields.
 * @returns The raw JSON body.
 */
const connectBody = (event: string, data: Record<string, unknown> = {}): string =>
  JSON.stringify({
    event,
    apiVersion: 'v2.1',
    uri: '/restapi/v2.1/accounts/acct-123/envelopes/env-1',
    retryCount: 0,
    configurationId: 1001,
    generatedDateTime: '2026-01-15T18:22:33.1230000Z',
    data: { accountId: 'acct-123', userId: 'user-1', envelopeId: 'env-1', ...data },
  })

const SUMMARY = {
  envelopeId: 'env-1',
  status: 'sent',
  recipients: {
    signers: [
      { recipientId: '1', email: 'alice@example.com', name: 'Alice', status: 'completed' },
      { recipientId: '2', email: 'bob@example.com', name: 'Bob', status: 'declined' },
    ],
  },
}

/**
 * Captures a synchronous or asynchronous rejection.
 * @param run - The call expected to fail.
 * @returns The thrown value.
 */
const failureOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to fail')
}

describe('DocuSign processWebhook', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.resetModules()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.DOCUSIGN_WEBHOOK_SECRET = SECRET
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  it('verifies the signature and normalizes envelope-completed', async () => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody('envelope-completed', { envelopeSummary: SUMMARY })

    const event = await processWebhook({ 'x-docusign-signature-1': sign(body) }, body)

    expect(event).toEqual({
      type: 'signature_request_all_signed',
      signatureRequestId: 'env-1',
      raw: JSON.parse(body),
    })
    expect(mockFetch).not.toHaveBeenCalled()
    expect(trackBondFailure).not.toHaveBeenCalled()
  })

  it('reports the signer of a recipient-completed event', async () => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody('recipient-completed', { recipientId: '1', envelopeSummary: SUMMARY })

    const event = await processWebhook({ 'x-docusign-signature-1': sign(body) }, body)

    expect(event.type).toBe('signature_request_signed')
    expect(event.signerEmail).toBe('alice@example.com')
  })

  it.each([
    ['envelope-declined', {}, 'signature_request_declined', 'bob@example.com'],
    ['recipient-declined', { recipientId: '2' }, 'signature_request_declined', 'bob@example.com'],
    ['envelope-voided', {}, 'signature_request_cancelled', undefined],
    ['envelope-sent', {}, 'unknown', undefined],
    ['recipient-delivered', { recipientId: '9' }, 'unknown', undefined],
  ])('maps %s', async (name, data, type, signerEmail) => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody(name, { ...data, envelopeSummary: SUMMARY })

    const event = await processWebhook({ 'x-docusign-signature-1': sign(body) }, body)

    expect(event.type).toBe(type)
    expect(event.signerEmail).toBe(signerEmail)
  })

  it('maps an expiry void to signature_request_expired', async () => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody('envelope-voided', {
      envelopeSummary: { ...SUMMARY, status: 'voided', voidedReason: 'Envelope has expired.' },
    })

    const event = await processWebhook({ 'x-docusign-signature-1': sign(body) }, body)

    expect(event.type).toBe('signature_request_expired')
  })

  it('accepts a Buffer body, any header casing, and an array header value', async () => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody('envelope-completed')

    const fromBuffer = await processWebhook(
      { 'X-DocuSign-Signature-1': sign(body) },
      Buffer.from(body, 'utf8'),
    )
    const fromArray = await processWebhook({ 'x-docusign-signature-1': [sign(body)] }, body)

    expect(fromBuffer.signatureRequestId).toBe('env-1')
    expect(fromArray.type).toBe('signature_request_all_signed')
  })

  it('accepts the delivery when any numbered signature matches (key rotation)', async () => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody('envelope-completed')

    const event = await processWebhook(
      {
        'x-docusign-signature-1': sign(body, 'old-key'),
        'x-docusign-signature-2': sign(body),
      },
      body,
    )

    expect(event.type).toBe('signature_request_all_signed')
  })

  it('takes the envelope id from the summary when data.envelopeId is absent', async () => {
    const { processWebhook } = await import('../index.js')
    const body = JSON.stringify({
      event: 'envelope-completed',
      data: { envelopeSummary: { ...SUMMARY, envelopeId: 'env-from-summary' } },
    })

    const event = await processWebhook({ 'x-docusign-signature-1': sign(body) }, body)

    expect(event.signatureRequestId).toBe('env-from-summary')
  })

  it('normalizes a payload without data to unknown with an empty id', async () => {
    const { processWebhook } = await import('../index.js')
    const body = JSON.stringify({ event: 'template-created' })

    const event = await processWebhook({ 'x-docusign-signature-1': sign(body) }, body)

    expect(event).toEqual({
      type: 'unknown',
      signatureRequestId: '',
      raw: { event: 'template-created' },
    })
  })

  it('rejects a forged signature with a 400-tagged DocuSignWebhookError', async () => {
    const { processWebhook, DocuSignWebhookError } = await import('../index.js')
    const body = connectBody('envelope-completed')

    const error = await failureOf(() =>
      processWebhook({ 'x-docusign-signature-1': sign(body, 'attacker-key') }, body),
    )

    expect(error).toBeInstanceOf(DocuSignWebhookError)
    expect(error).toMatchObject({
      name: 'DocuSignWebhookError',
      statusCode: 400,
      errorKey: 'esign.webhook.rejected',
      message: 'DocuSign webhook signature verification failed.',
    })
    expect(trackBondFailure).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalled()
  })

  it('rejects a body altered after signing', async () => {
    const { processWebhook, DocuSignWebhookError } = await import('../index.js')
    const body = connectBody('envelope-voided')
    const tampered = body.replace('envelope-voided', 'envelope-completed')

    await expect(
      processWebhook({ 'x-docusign-signature-1': sign(body) }, tampered),
    ).rejects.toBeInstanceOf(DocuSignWebhookError)
  })

  it.each([
    [{}, 'is missing the X-DocuSign-Signature-1 header'],
    [{ 'x-docusign-signature-1': '' }, 'is missing the X-DocuSign-Signature-1 header'],
    [{ 'x-docusign-signature-1': 'c2hvcnQ=' }, 'signature verification failed'],
    [{ 'x-docusign-signature-1': '!!!not base64!!!' }, 'signature verification failed'],
    [{ 'x-docusign-signature': 'unnumbered' }, 'is missing the X-DocuSign-Signature-1 header'],
  ])('rejects headers %o', async (headers, message) => {
    const { processWebhook, DocuSignWebhookError } = await import('../index.js')

    const error = await failureOf(() => processWebhook(headers, connectBody('envelope-completed')))

    expect(error).toBeInstanceOf(DocuSignWebhookError)
    expect((error as Error).message).toContain(message)
  })

  it('rejects a correctly signed body that is not a JSON object', async () => {
    const { processWebhook, DocuSignWebhookError } = await import('../index.js')

    for (const body of ['<DocuSignEnvelopeInformation/>', '[1,2]', 'null']) {
      const error = await failureOf(() =>
        processWebhook({ 'x-docusign-signature-1': sign(body) }, body),
      )
      expect(error).toBeInstanceOf(DocuSignWebhookError)
      expect((error as Error).message).toContain('JSON (SIM event model)')
    }
  })

  it('refuses an already-parsed body with a TypeError naming req.rawBody', async () => {
    const { processWebhook } = await import('../index.js')
    const body = connectBody('envelope-completed')

    const error = await failureOf(() =>
      processWebhook({ 'x-docusign-signature-1': sign(body) }, JSON.parse(body)),
    )

    expect(error).toBeInstanceOf(TypeError)
    expect((error as Error).message).toContain('processWebhook(req.headers, req.rawBody)')
    expect(logger.error).toHaveBeenCalled()
  })

  it('throws config.notConfigured when DOCUSIGN_WEBHOOK_SECRET is missing', async () => {
    delete process.env.DOCUSIGN_WEBHOOK_SECRET
    const { processWebhook } = await import('../index.js')
    const body = connectBody('envelope-completed')

    const error = await failureOf(() =>
      processWebhook({ 'x-docusign-signature-1': sign(body) }, body),
    )

    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((error as Error).message).toContain('DOCUSIGN_WEBHOOK_SECRET is not set')
  })

  it('reads DOCUSIGN_WEBHOOK_SECRET at call time', async () => {
    delete process.env.DOCUSIGN_WEBHOOK_SECRET
    const { processWebhook } = await import('../index.js')
    process.env.DOCUSIGN_WEBHOOK_SECRET = 'late-secret'
    const body = connectBody('envelope-completed')

    const event = await processWebhook(
      { 'x-docusign-signature-1': sign(body, 'late-secret') },
      body,
    )

    expect(event.type).toBe('signature_request_all_signed')
  })

  describe('verifyDocuSignSignature', () => {
    it('matches only the exact body and key', async () => {
      const { verifyDocuSignSignature } = await import('../index.js')
      const body = '{"event":"envelope-completed"}'

      expect(verifyDocuSignSignature(body, sign(body), SECRET)).toBe(true)
      expect(verifyDocuSignSignature(Buffer.from(body), ` ${sign(body)} `, SECRET)).toBe(true)
      expect(verifyDocuSignSignature(`${body} `, sign(body), SECRET)).toBe(false)
      expect(verifyDocuSignSignature(body, sign(body), 'other')).toBe(false)
      expect(verifyDocuSignSignature(body, '', SECRET)).toBe(false)
    })
  })
})
