/**
 * Tests for the Brevo email provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock the global fetch the transport uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

vi.mock('@molecule/api-emails', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
}))

/**
 * Builds a JSON `Response` the way Brevo answers.
 * @param status - HTTP status.
 * @param body - JSON body.
 * @returns The response.
 */
const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

/** The success body Brevo returns for `POST /smtp/email`. */
const accepted = (messageId = '<202612171200.12345678901@smtp-relay.mailin.fr>'): Response =>
  jsonResponse(201, { messageId })

/**
 * Reads the single request the transport made.
 * @returns The URL, init, headers and parsed JSON body of the first fetch call.
 */
const lastRequest = (): {
  url: string
  init: RequestInit | undefined
  headers: Headers
  body: Record<string, unknown>
} => {
  const call = mockFetch.mock.calls[0]
  if (!call) throw new Error('fetch was not called')
  const [input, init] = call
  return {
    url: String(input),
    init,
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

/**
 * Runs a promise expected to reject and returns the rejection reason.
 * @param promise - The promise under test.
 * @returns The rejection reason.
 */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  let caught: unknown
  await promise.then(
    () => {
      throw new Error('expected the promise to reject')
    },
    (e: unknown) => {
      caught = e
    },
  )
  return caught
}

/** A minimal valid message. */
const baseMessage = {
  from: 'sender@example.com',
  to: 'recipient@example.com',
  subject: 'Test Subject',
  text: 'Test body',
}

describe('Brevo Email Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.BREVO_API_KEY = 'xkeysib-test-key'
    delete process.env.BREVO_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
    vi.resetModules()
  })

  describe('sendMail', () => {
    it('sends an email and returns the Brevo messageId', async () => {
      mockFetch.mockResolvedValue(accepted('<msg-1@smtp-relay.mailin.fr>'))

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({ ...baseMessage, html: '<p>Test body</p>' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(result).toEqual({
        accepted: ['recipient@example.com'],
        rejected: [],
        messageId: '<msg-1@smtp-relay.mailin.fr>',
        response: '201',
      })
    })

    it('POSTs the Brevo request shape to /v3/smtp/email with the api-key header', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({ ...baseMessage, html: '<p>Test body</p>' })

      const { url, init, headers, body } = lastRequest()
      expect(url).toBe('https://api.brevo.com/v3/smtp/email')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(headers.get('api-key')).toBe('xkeysib-test-key')
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('content-type')).toBe('application/json')
      expect(body).toEqual({
        sender: { email: 'sender@example.com' },
        to: [{ email: 'recipient@example.com' }],
        subject: 'Test Subject',
        htmlContent: '<p>Test body</p>',
        textContent: 'Test body',
      })
    })

    it('handles a 2xx response without a messageId', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 201 }))

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail(baseMessage)

      expect(result.accepted).toEqual(['recipient@example.com'])
      expect(result.rejected).toEqual([])
      expect(result.messageId).toBeUndefined()
      expect(result.response).toBe('201')
    })

    it('ignores a non-string messageId in the response body', async () => {
      mockFetch.mockResolvedValue(jsonResponse(201, { messageId: 42 }))

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail(baseMessage)

      expect(result.messageId).toBeUndefined()
    })

    it('handles multiple recipients', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        ...baseMessage,
        to: ['recipient1@example.com', 'recipient2@example.com'],
      })

      expect(result.accepted).toEqual(['recipient1@example.com', 'recipient2@example.com'])
      expect(result.rejected).toEqual([])
      expect(lastRequest().body.to).toEqual([
        { email: 'recipient1@example.com' },
        { email: 'recipient2@example.com' },
      ])
    })

    it('maps EmailAddress objects to { email, name }', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        ...baseMessage,
        from: { name: 'Sender', address: 'sender@example.com' },
        to: { name: 'Recipient', address: 'recipient@example.com' },
      })

      expect(result.accepted).toEqual(['recipient@example.com'])
      const { body } = lastRequest()
      expect(body.sender).toEqual({ name: 'Sender', email: 'sender@example.com' })
      expect(body.to).toEqual([{ name: 'Recipient', email: 'recipient@example.com' }])
    })

    it('omits an empty or whitespace-only display name', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        ...baseMessage,
        from: { name: '   ', address: 'sender@example.com' },
        to: { name: '', address: 'recipient@example.com' },
      })

      const { body } = lastRequest()
      expect(body.sender).toEqual({ email: 'sender@example.com' })
      expect(body.to).toEqual([{ email: 'recipient@example.com' }])
    })

    it('splits `Name <address>` strings into Brevo address objects and unquotes quoted names', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        ...baseMessage,
        from: 'Acme <no-reply@acme.example>',
        to: [
          '"Doe, \\"Jane\\"" <jane@example.com>',
          '<bare@example.com>',
          '  padded@example.com  ',
          'Bob < bob@example.com > ',
        ],
      })

      expect(result.accepted).toEqual([
        'jane@example.com',
        'bare@example.com',
        'padded@example.com',
        'bob@example.com',
      ])
      const { body } = lastRequest()
      expect(body.sender).toEqual({ name: 'Acme', email: 'no-reply@acme.example' })
      expect(body.to).toEqual([
        { name: 'Doe, "Jane"', email: 'jane@example.com' },
        { email: 'bare@example.com' },
        { email: 'padded@example.com' },
        { name: 'Bob', email: 'bob@example.com' },
      ])
    })

    it('collapses CR/LF in display names so a name can never inject a header', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        ...baseMessage,
        from: 'Evil\r\nBcc: victim@example.com <sender@example.com>',
        to: { name: 'Bob\r\nBcc: victim@example.com', address: 'recipient@example.com' },
      })

      const { body } = lastRequest()
      expect(body.sender).toEqual({
        name: 'Evil Bcc: victim@example.com',
        email: 'sender@example.com',
      })
      expect(body.to).toEqual([
        { name: 'Bob Bcc: victim@example.com', email: 'recipient@example.com' },
      ])
    })

    it('maps cc, bcc and replyTo to cc, bcc and replyTo address objects', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        ...baseMessage,
        cc: ['cc1@example.com', { name: 'CC Two', address: 'cc2@example.com' }],
        bcc: 'bcc@example.com',
        replyTo: { name: 'Support', address: 'support@example.com' },
      })

      const { body } = lastRequest()
      expect(body.cc).toEqual([
        { email: 'cc1@example.com' },
        { name: 'CC Two', email: 'cc2@example.com' },
      ])
      expect(body.bcc).toEqual([{ email: 'bcc@example.com' }])
      expect(body.replyTo).toEqual({ name: 'Support', email: 'support@example.com' })
      expect(body).not.toHaveProperty('reply_to')
    })

    it('accepts a string replyTo in `Name <address>` form', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({ ...baseMessage, replyTo: 'Help Desk <help@example.com>' })

      expect(lastRequest().body.replyTo).toEqual({ name: 'Help Desk', email: 'help@example.com' })
    })

    it('omits cc/bcc/replyTo/attachment/htmlContent keys when they are empty or absent', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({ ...baseMessage, cc: [], bcc: [], attachments: [] })

      const { body } = lastRequest()
      expect(body).not.toHaveProperty('cc')
      expect(body).not.toHaveProperty('bcc')
      expect(body).not.toHaveProperty('replyTo')
      expect(body).not.toHaveProperty('attachment')
      expect(body).not.toHaveProperty('htmlContent')
      expect(body.textContent).toBe('Test body')
    })

    it('sends an html-only message without textContent', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        html: '<p>Only HTML</p>',
      })

      const { body } = lastRequest()
      expect(body.htmlContent).toBe('<p>Only HTML</p>')
      expect(body).not.toHaveProperty('textContent')
    })

    it('does not forward the i18n keys or core-only field names to Brevo', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        ...baseMessage,
        html: '<p>x</p>',
        subjectKey: 'email.subject',
        textKey: 'email.text',
        htmlKey: 'email.html',
      })

      const { body } = lastRequest()
      for (const key of ['from', 'text', 'html', 'subjectKey', 'textKey', 'htmlKey']) {
        expect(body).not.toHaveProperty(key)
      }
    })
  })

  describe('vendor errors', () => {
    it('maps a Brevo JSON error body to a BrevoApiError (status + code + message) and reports it', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(400, { code: 'invalid_parameter', message: 'sender is invalid / inactive' }),
      )

      const { sendMail } = await import('../sendMail.js')
      const { BrevoApiError } = await import('../transport.js')
      const { trackBondFailure } = await import('@molecule/api-analytics')

      const caught = await rejectionOf(sendMail(baseMessage))

      expect(caught).toBeInstanceOf(BrevoApiError)
      if (!(caught instanceof BrevoApiError)) throw new Error('unreachable')
      expect(caught.name).toBe('BrevoApiError')
      expect(caught.status).toBe(400)
      expect(caught.code).toBe('invalid_parameter')
      expect(caught.body).toEqual({
        code: 'invalid_parameter',
        message: 'sender is invalid / inactive',
      })
      expect(caught.message).toBe(
        'Brevo API error 400 (invalid_parameter): sender is invalid / inactive',
      )
      // Not a tagged molecule error: the API middleware must NOT echo Brevo's status.
      expect((caught as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((caught as { errorKey?: unknown }).errorKey).toBeUndefined()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'send',
        error: { name: 'BrevoHttp400' },
      })
    })

    it.each([
      [401, 'unauthorized', 'Key not found'],
      [402, 'not_enough_credits', 'Not enough credits'],
      [403, 'permission_denied', 'Unable to send email. Your SMTP account is not yet activated.'],
      [429, 'too_many_requests', 'The expected rate limit is exceeded.'],
    ])('maps a %i %s response to a BrevoApiError', async (status, code, message) => {
      mockFetch.mockResolvedValue(jsonResponse(status, { code, message }))

      const { sendMail } = await import('../sendMail.js')
      const { BrevoApiError } = await import('../transport.js')
      const { trackBondFailure } = await import('@molecule/api-analytics')

      const caught = await rejectionOf(sendMail(baseMessage))

      expect(caught).toBeInstanceOf(BrevoApiError)
      if (!(caught instanceof BrevoApiError)) throw new Error('unreachable')
      expect(caught.status).toBe(status)
      expect(caught.code).toBe(code)
      expect(caught.message).toBe(`Brevo API error ${status} (${code}): ${message}`)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'send',
        error: { name: `BrevoHttp${status}` },
      })
    })

    it('maps a non-JSON error response (e.g. a gateway 502 page) to a BrevoApiError', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const { sendMail } = await import('../sendMail.js')
      const { BrevoApiError } = await import('../transport.js')
      const { trackBondFailure } = await import('@molecule/api-analytics')

      const caught = await rejectionOf(sendMail(baseMessage))

      expect(caught).toBeInstanceOf(BrevoApiError)
      if (!(caught instanceof BrevoApiError)) throw new Error('unreachable')
      expect(caught.status).toBe(502)
      expect(caught.code).toBeUndefined()
      expect(caught.body).toBeUndefined()
      expect(caught.message).toBe('Brevo API error 502: <html>Bad Gateway</html>')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'send',
        error: { name: 'BrevoHttp502' },
      })
    })

    it('reports an empty error body as "no response body"', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 500 }))

      const { sendMail } = await import('../sendMail.js')

      await expect(sendMail(baseMessage)).rejects.toThrow('Brevo API error 500: no response body')
    })

    it('ignores non-string fields in a JSON error body', async () => {
      mockFetch.mockResolvedValue(jsonResponse(400, { code: 7, message: ['x'] }))

      const { sendMail } = await import('../sendMail.js')
      const { BrevoApiError } = await import('../transport.js')

      const caught = await rejectionOf(sendMail(baseMessage))

      expect(caught).toBeInstanceOf(BrevoApiError)
      if (!(caught instanceof BrevoApiError)) throw new Error('unreachable')
      expect(caught.code).toBeUndefined()
      expect(caught.body).toEqual({ code: undefined, message: undefined })
      expect(caught.message).toBe('Brevo API error 400: {"code":7,"message":["x"]}')
    })

    it('rethrows a network failure and reports it', async () => {
      const failure = new Error('fetch failed')
      mockFetch.mockRejectedValue(failure)

      const { sendMail } = await import('../sendMail.js')
      const { trackBondFailure } = await import('@molecule/api-analytics')

      await expect(sendMail(baseMessage)).rejects.toBe(failure)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'send',
        error: { name: 'BrevoError' },
      })
    })
  })

  describe('attachments', () => {
    it('base64-encodes Buffer and string content as { content, name } without a content type', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        ...baseMessage,
        attachments: [
          {
            filename: 'report.pdf',
            content: Buffer.from('%PDF-1.4'),
            contentType: 'application/pdf',
          },
          { filename: 'notes.txt', content: 'hello world' },
        ],
      })

      const { body } = lastRequest()
      expect(body.attachment).toEqual([
        { name: 'report.pdf', content: Buffer.from('%PDF-1.4').toString('base64') },
        { name: 'notes.txt', content: Buffer.from('hello world', 'utf-8').toString('base64') },
      ])
      expect(body).not.toHaveProperty('attachments')
    })

    it('honors the attachment encoding for string content (base64 input is passed through)', async () => {
      mockFetch.mockResolvedValue(accepted())

      const { sendMail } = await import('../sendMail.js')

      const alreadyBase64 = Buffer.from('binary payload').toString('base64')
      await sendMail({
        ...baseMessage,
        attachments: [
          { filename: 'blob.bin', content: alreadyBase64, encoding: 'base64' },
          { filename: 'hex.bin', content: '68656c6c6f', encoding: 'hex' },
          { filename: 'odd.txt', content: 'plain', encoding: 'not-an-encoding' },
        ],
      })

      const { body } = lastRequest()
      expect(body.attachment).toEqual([
        { name: 'blob.bin', content: alreadyBase64 },
        { name: 'hex.bin', content: Buffer.from('hello').toString('base64') },
        { name: 'odd.txt', content: Buffer.from('plain', 'utf-8').toString('base64') },
      ])
    })

    it('throws for stream attachments before any request is made and reports the prepare failure', async () => {
      const { sendMail } = await import('../sendMail.js')
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { Readable } = await import('node:stream')

      await expect(
        sendMail({
          ...baseMessage,
          attachments: [{ filename: 'stream.txt', content: Readable.from(['chunk']) }],
        }),
      ).rejects.toThrow('Stream attachments are not supported by the Brevo provider')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'prepare',
        error: { name: 'EmailConfigurationOrMessageError' },
      })
    })

    it('refuses inline (cid) attachments with the fix, before any request', async () => {
      const { sendMail } = await import('../sendMail.js')

      const caught = await rejectionOf(
        sendMail({
          ...baseMessage,
          html: '<img src="cid:logo">',
          attachments: [{ filename: 'logo.png', content: Buffer.from([0x89]), cid: 'logo' }],
        }),
      )

      expect(caught).toBeInstanceOf(TypeError)
      expect((caught as Error).message).toContain(
        'Inline (cid) attachments are not supported by the Brevo provider (logo.png)',
      )
      expect((caught as Error).message).toContain('https URL')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('sender resolution', () => {
    it.each([
      ['an empty string', ''],
      ['a whitespace-only address object', { name: 'Nobody', address: '  ' }],
      ['a name with empty angle brackets', 'Acme <>'],
    ])('refuses %s as from before any request, naming the fix', async (_label, from) => {
      const { sendMail } = await import('../sendMail.js')
      const { trackBondFailure } = await import('@molecule/api-analytics')

      const caught = await rejectionOf(sendMail({ ...baseMessage, from }))

      expect(caught).toBeInstanceOf(TypeError)
      expect((caught as Error).message).toContain('The email has no from address')
      expect((caught as Error).message).toContain('verified in Brevo')
      // A message error, not a config-missing 503.
      expect((caught as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'prepare',
        error: { name: 'EmailConfigurationOrMessageError' },
      })
    })
  })

  describe('provider', () => {
    it('implements the EmailTransport interface', async () => {
      const { provider } = await import('../provider.js')
      const { sendMail } = await import('../sendMail.js')

      expect(Object.keys(provider)).toEqual(['sendMail'])
      expect(typeof provider.sendMail).toBe('function')
      expect(provider.sendMail).toBe(sendMail)
    })

    it('sends through provider.sendMail', async () => {
      mockFetch.mockResolvedValue(accepted('<provider@smtp-relay.mailin.fr>'))

      const { provider } = await import('../provider.js')

      const result = await provider.sendMail(baseMessage)

      expect(result.messageId).toBe('<provider@smtp-relay.mailin.fr>')
    })

    it('works when bonded through the core setTransport', async () => {
      mockFetch.mockResolvedValue(accepted('<core@smtp-relay.mailin.fr>'))

      const { provider } = await import('../provider.js')
      const core = await import('@molecule/api-emails')

      core.setTransport(provider)
      const result = await core.sendMail(baseMessage)

      expect(result.messageId).toBe('<core@smtp-relay.mailin.fr>')
      expect(lastRequest().url).toBe('https://api.brevo.com/v3/smtp/email')
    })
  })

  describe('transport', () => {
    it('reports a direct client failure once and preserves the vendor error', async () => {
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { getClient } = await import('../transport.js')
      const error = new Error('test delivery failed')
      mockFetch.mockRejectedValueOnce(error)
      await expect(
        getClient().send({ sender: { email: 'a@x' }, to: [{ email: 'b@x' }], subject: 'hello' }),
      ).rejects.toBe(error)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'send',
        error: { name: 'BrevoError' },
      })
    })

    it('rejects CR and LF in addresses and subjects before contacting the vendor', async () => {
      const { sendMail } = await import('../sendMail.js')
      for (const fields of [
        { to: 'a\rb' },
        { from: 'sender@example.com\r\n' },
        { cc: 'Name <c\r\nd@example.com>' },
        { bcc: { address: 'e\nf@example.com' } },
        { replyTo: { address: 'a\nb' } },
        { subject: 'a\r\nb' },
      ]) {
        await expect(sendMail({ ...baseMessage, ...fields })).rejects.toThrow('one line')
      }
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects a multi-line display name passed straight to the client', async () => {
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { getClient } = await import('../transport.js')

      const caught = await rejectionOf(
        getClient().send({
          sender: { email: 'a@x.com', name: 'A\r\nBcc: victim@x.com' },
          to: [{ email: 'b@x.com' }],
          subject: 'hello',
        }),
      )

      expect(caught).toBeInstanceOf(TypeError)
      expect((caught as Error).message).toBe(
        'Email addresses, display names and subjects must fit on one line',
      )
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'send',
        error: { name: 'BrevoError' },
      })
    })

    it('records a missing key without forwarding the email in telemetry', async () => {
      delete process.env.BREVO_API_KEY
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      await expect(sendMail({ from: 'a@x', to: 'b@x', subject: 'private' })).rejects.toThrow(
        'BREVO_API_KEY',
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-brevo',
        operation: 'prepare',
        error: { name: 'EmailConfigurationOrMessageError' },
      })
    })

    it('exports getClient returning a stable client', async () => {
      const { getClient } = await import('../transport.js')

      expect(typeof getClient).toBe('function')
      const client = getClient()
      expect(typeof client.send).toBe('function')
      expect(getClient()).toBe(client)
    })

    it('tags a missing key as a config-missing 503 when the client is used directly', async () => {
      delete process.env.BREVO_API_KEY
      const { getClient } = await import('../transport.js')

      const caught = await rejectionOf(
        getClient().send({
          sender: { email: 'a@x.com' },
          to: [{ email: 'b@y.com' }],
          subject: 'Hi',
        }),
      )

      expect((caught as { statusCode?: number }).statusCode).toBe(503)
      expect((caught as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('lazy configuration (env read at send time, not import)', () => {
    it('does NOT touch fetch or the environment at import time', async () => {
      delete process.env.BREVO_API_KEY
      const { getClient } = await import('../transport.js')

      // Importing / obtaining the client must not read env or make a request.
      getClient()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('honors BREVO_API_KEY resolved AFTER import (late secrets), not the import-time value', async () => {
      // The key is ABSENT when the bond is imported and only lands in
      // process.env afterwards (a secrets bond resolving at startup).
      delete process.env.BREVO_API_KEY
      const { sendMail } = await import('../sendMail.js')

      process.env.BREVO_API_KEY = 'xkeysib-late-resolved'
      mockFetch.mockResolvedValue(accepted())

      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(lastRequest().headers.get('api-key')).toBe('xkeysib-late-resolved')
    })

    it('honors BREVO_BASE_URL resolved AFTER import (late secrets), trimming trailing slashes', async () => {
      delete process.env.BREVO_BASE_URL
      const { sendMail } = await import('../sendMail.js')

      process.env.BREVO_BASE_URL = 'https://late-broker.example.com/brevo/v3//'
      mockFetch.mockResolvedValue(accepted())

      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().url).toBe('https://late-broker.example.com/brevo/v3/smtp/email')
    })

    it('tags the missing-key error as a config-missing 503 naming the setup page', async () => {
      // The API middleware (classifyTaggedError) maps this to a clean 503 +
      // 'config.notConfigured' instead of an opaque Brevo 401.
      delete process.env.BREVO_API_KEY
      const { sendMail } = await import('../sendMail.js')

      const caught = await rejectionOf(
        sendMail({ from: 'a@x', to: 'test@test.com', subject: 'Test' }),
      )

      const message = (caught as { message?: string }).message
      expect(message).toContain('BREVO_API_KEY is not set')
      expect(message).toContain('https://app.brevo.com/settings/keys/api')
      expect((caught as { statusCode?: number }).statusCode).toBe(503)
      expect((caught as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('treats an empty BREVO_API_KEY as missing', async () => {
      process.env.BREVO_API_KEY = ''
      const { sendMail } = await import('../sendMail.js')

      await expect(sendMail(baseMessage)).rejects.toThrow('BREVO_API_KEY is not set')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses the default base URL when BREVO_BASE_URL is missing or empty', async () => {
      process.env.BREVO_BASE_URL = ''
      mockFetch.mockResolvedValue(accepted())

      const { sendMail, BREVO_DEFAULT_BASE_URL } = await import('../index.js')
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(BREVO_DEFAULT_BASE_URL).toBe('https://api.brevo.com/v3')
      expect(lastRequest().url).toBe('https://api.brevo.com/v3/smtp/email')
    })
  })

  describe('index exports', () => {
    it('exports all expected items', async () => {
      const exports = await import('../index.js')

      expect(typeof exports.sendMail).toBe('function')
      expect(typeof exports.provider.sendMail).toBe('function')
      expect(typeof exports.getClient).toBe('function')
      expect(typeof exports.BrevoApiError).toBe('function')
      expect(exports.BREVO_DEFAULT_BASE_URL).toBe('https://api.brevo.com/v3')
      expect(exports.emailsBrevoSecretDefinitions.map((d) => d.key)).toEqual([
        'BREVO_API_KEY',
        'BREVO_BASE_URL',
      ])
    })

    it('defines each secret with a labelled description, help URL and example', async () => {
      const { emailsBrevoSecretDefinitions } = await import('../secrets.js')

      for (const definition of emailsBrevoSecretDefinitions) {
        expect(definition.description).toMatch(/^Brevo .+ — .+/)
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
      }
    })

    it('registers BREVO_API_KEY and BREVO_BASE_URL in the @molecule/api-secrets registry when the barrel is imported', async () => {
      await import('../index.js')
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      expect(getSecretDefinition('BREVO_API_KEY')?.required).toBe(true)
      expect(getSecretDefinition('BREVO_BASE_URL')?.required).toBe(false)
    })
  })

  describe('browser guard', () => {
    it('is inert in a plain node runtime (no browser globals)', async () => {
      await expect(import('../browser-guard.js')).resolves.toBeDefined()
    })

    it('is inert under jsdom/SSR (browser globals + node runtime)', async () => {
      vi.stubGlobal('window', {})
      vi.stubGlobal('document', {})

      await expect(import('../browser-guard.js')).resolves.toBeDefined()
    })

    it('throws a self-naming error in a browser bundle (browser globals, no node)', async () => {
      vi.stubGlobal('window', {})
      vi.stubGlobal('document', {})
      vi.stubGlobal('process', { versions: {} })

      await expect(import('../browser-guard.js')).rejects.toThrow(
        '@molecule/api-emails-brevo is SERVER-ONLY',
      )
    })
  })
})
