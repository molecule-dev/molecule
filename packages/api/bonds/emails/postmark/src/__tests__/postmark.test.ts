/**
 * Tests for Postmark email provider.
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

/**
 * Builds a JSON `Response` the way Postmark answers.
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
 * Builds Postmark's success body for one accepted message.
 * @param messageId - The `MessageID` Postmark assigned.
 * @returns The 200 response.
 */
const okResponse = (messageId = 'test-message-id'): Response =>
  jsonResponse(200, {
    To: 'recipient@example.com',
    SubmittedAt: '2026-12-17T07:25:01.4178645-05:00',
    MessageID: messageId,
    ErrorCode: 0,
    Message: 'OK',
  })

/**
 * Reads the single request the transport made.
 * @returns The URL, headers and parsed JSON body of the first fetch call.
 */
const lastRequest = (): { url: string; headers: Headers; body: Record<string, unknown> } => {
  const call = mockFetch.mock.calls[0]
  if (!call) throw new Error('fetch was not called')
  const [input, init] = call
  return {
    url: String(input),
    headers: new Headers(init?.headers),
    body: JSON.parse(String(init?.body)) as Record<string, unknown>,
  }
}

describe('Postmark Email Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.POSTMARK_SERVER_TOKEN = 'test-postmark-server-token'
    delete process.env.POSTMARK_MESSAGE_STREAM
    delete process.env.POSTMARK_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
    vi.resetModules()
  })

  describe('sendMail', () => {
    it('should send an email successfully', async () => {
      mockFetch.mockResolvedValue(okResponse())

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
        html: '<p>Test body</p>',
      })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(result).toEqual({
        accepted: ['recipient@example.com'],
        rejected: [],
        messageId: 'test-message-id',
        response: '200',
      })
    })

    it('POSTs the Postmark request shape to /email with the server-token header', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
        html: '<p>Test body</p>',
      })

      const [, init] = mockFetch.mock.calls[0] ?? []
      const { url, headers, body } = lastRequest()
      expect(url).toBe('https://api.postmarkapp.com/email')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(headers.get('x-postmark-server-token')).toBe('test-postmark-server-token')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('content-type')).toBe('application/json')
      expect(headers.get('authorization')).toBeNull()
      expect(body).toEqual({
        From: 'sender@example.com',
        To: 'recipient@example.com',
        Subject: 'Test Subject',
        TextBody: 'Test body',
        HtmlBody: '<p>Test body</p>',
      })
    })

    it('should handle a 2xx response without a MessageID', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 200 }))

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      })

      expect(result.accepted).toEqual(['recipient@example.com'])
      expect(result.rejected).toEqual([])
      expect(result.messageId).toBeUndefined()
      expect(result.response).toBe('200')
    })

    it('ignores a MessageID that is not a string', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { MessageID: 42, ErrorCode: 0 }))

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      })

      expect(result.messageId).toBeUndefined()
      expect(result.accepted).toEqual(['recipient@example.com'])
    })

    it('should handle multiple recipients as one comma-separated To string', async () => {
      mockFetch.mockResolvedValue(okResponse())

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        from: 'sender@example.com',
        to: ['recipient1@example.com', 'recipient2@example.com'],
        subject: 'Test Subject',
        text: 'Test body',
      })

      expect(result.accepted).toEqual(['recipient1@example.com', 'recipient2@example.com'])
      expect(result.rejected).toEqual([])
      expect(lastRequest().body.To).toBe('recipient1@example.com, recipient2@example.com')
    })

    it('should handle EmailAddress objects as `Name <address>`', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      const result = await sendMail({
        from: { name: 'Sender', address: 'sender@example.com' },
        to: { name: 'Recipient', address: 'recipient@example.com' },
        subject: 'Test Subject',
        text: 'Test body',
      })

      expect(result.accepted).toEqual(['recipient@example.com'])
      const { body } = lastRequest()
      expect(body.From).toBe('Sender <sender@example.com>')
      expect(body.To).toBe('Recipient <recipient@example.com>')
    })

    it('sends an EmailAddress with a blank name as the bare address', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: { name: '  ', address: 'sender@example.com' },
        to: { address: 'recipient@example.com' },
        subject: 'Test Subject',
        text: 'Test body',
      })

      const { body } = lastRequest()
      expect(body.From).toBe('sender@example.com')
      expect(body.To).toBe('recipient@example.com')
    })

    it('quotes display names that carry address syntax and strips CR/LF from them', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: { name: 'Doe, "Jane"', address: 'sender@example.com' },
        to: [
          { name: 'Bob\r\nBcc: victim@example.com', address: 'recipient@example.com' },
          { name: 'Receiver, Jr.', address: 'junior@example.com' },
        ],
        subject: 'Test Subject',
        text: 'Test body',
      })

      const { body } = lastRequest()
      expect(body.From).toBe('"Doe, \\"Jane\\"" <sender@example.com>')
      // The quoted comma keeps "Receiver, Jr." ONE recipient in the comma-separated list.
      expect(body.To).toBe(
        '"Bob Bcc: victim@example.com" <recipient@example.com>, "Receiver, Jr." <junior@example.com>',
      )
    })

    it('maps cc, bcc and replyTo to Cc, Bcc and ReplyTo', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        cc: ['cc1@example.com', { name: 'CC Two', address: 'cc2@example.com' }],
        bcc: 'bcc@example.com',
        replyTo: { name: 'Support', address: 'support@example.com' },
        subject: 'Test Subject',
        text: 'Test body',
      })

      const { body } = lastRequest()
      expect(body.Cc).toBe('cc1@example.com, CC Two <cc2@example.com>')
      expect(body.Bcc).toBe('bcc@example.com')
      expect(body.ReplyTo).toBe('Support <support@example.com>')
      expect(body).not.toHaveProperty('replyTo')
      expect(body).not.toHaveProperty('reply_to')
    })

    it('omits Cc/Bcc/ReplyTo/Attachments/HtmlBody/MessageStream keys when they are empty or absent', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        cc: [],
        bcc: [],
        subject: 'Test Subject',
        text: 'Test body',
        attachments: [],
      })

      const { body } = lastRequest()
      expect(body).not.toHaveProperty('Cc')
      expect(body).not.toHaveProperty('Bcc')
      expect(body).not.toHaveProperty('ReplyTo')
      expect(body).not.toHaveProperty('Attachments')
      expect(body).not.toHaveProperty('HtmlBody')
      expect(body).not.toHaveProperty('MessageStream')
      expect(body).not.toHaveProperty('Headers')
    })

    it('sends an html-only message without a TextBody key', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        html: '<p>Only html</p>',
      })

      const { body } = lastRequest()
      expect(body.HtmlBody).toBe('<p>Only html</p>')
      expect(body).not.toHaveProperty('TextBody')
    })
  })

  describe('vendor errors', () => {
    it('maps a Postmark JSON error body to a PostmarkApiError (status + code + message)', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(422, {
          ErrorCode: 406,
          Message:
            'You tried to send to a recipient that has been marked as inactive. Found inactive addresses: recipient@example.com.',
        }),
      )

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      const { PostmarkApiError } = await import('../transport.js')

      let caught: unknown
      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }).catch((e: unknown) => {
        caught = e
      })

      expect(caught).toBeInstanceOf(PostmarkApiError)
      expect(caught).toBeInstanceOf(Error)
      if (!(caught instanceof PostmarkApiError)) throw new Error('unreachable')
      expect(caught.name).toBe('PostmarkApiError')
      expect(caught.status).toBe(422)
      expect(caught.code).toBe(406)
      expect(caught.body).toEqual({
        ErrorCode: 406,
        Message:
          'You tried to send to a recipient that has been marked as inactive. Found inactive addresses: recipient@example.com.',
      })
      expect(caught.message).toBe(
        'Postmark API error 422 (ErrorCode 406): You tried to send to a recipient that has been marked as inactive. Found inactive addresses: recipient@example.com.',
      )
      // Not a tagged molecule error: the API middleware must NOT echo Postmark's status.
      expect((caught as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect((caught as { errorKey?: unknown }).errorKey).toBeUndefined()
      // Telemetry names the class (status + ErrorCode) and never carries the
      // vendor message, which quotes the recipient's address.
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkHttp422Code406' },
      })
    })

    it('maps a 401 for a bad server token to a PostmarkApiError and reports it', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(401, {
          ErrorCode: 10,
          Message: 'Request does not contain a valid Server token.',
        }),
      )

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      const { PostmarkApiError } = await import('../transport.js')

      let caught: unknown
      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }).catch((e: unknown) => {
        caught = e
      })

      if (!(caught instanceof PostmarkApiError)) throw new Error('expected a PostmarkApiError')
      expect(caught.status).toBe(401)
      expect(caught.code).toBe(10)
      expect((caught as { statusCode?: unknown }).statusCode).toBeUndefined()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkHttp401Code10' },
      })
    })

    it('maps a non-JSON error response (e.g. a gateway 502 page) to a PostmarkApiError', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      const { PostmarkApiError } = await import('../transport.js')

      let caught: unknown
      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }).catch((e: unknown) => {
        caught = e
      })

      expect(caught).toBeInstanceOf(PostmarkApiError)
      if (!(caught instanceof PostmarkApiError)) throw new Error('unreachable')
      expect(caught.status).toBe(502)
      expect(caught.code).toBeUndefined()
      expect(caught.body).toBeUndefined()
      expect(caught.message).toBe('Postmark API error 502: <html>Bad Gateway</html>')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkHttp502' },
      })
    })

    it('reports an empty error response as "no response body"', async () => {
      mockFetch.mockResolvedValue(new Response('', { status: 503 }))

      const { sendMail } = await import('../sendMail.js')

      await expect(
        sendMail({
          from: 'sender@example.com',
          to: 'recipient@example.com',
          subject: 'Test Subject',
          text: 'Test body',
        }),
      ).rejects.toThrow('Postmark API error 503: no response body')
    })

    it('does not trust wrongly typed error fields from the wire', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(422, { ErrorCode: '406', Message: { nested: true } }),
      )

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      const { PostmarkApiError } = await import('../transport.js')

      let caught: unknown
      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }).catch((e: unknown) => {
        caught = e
      })

      if (!(caught instanceof PostmarkApiError)) throw new Error('expected a PostmarkApiError')
      expect(caught.status).toBe(422)
      expect(caught.code).toBeUndefined()
      // The body was JSON, but neither wrongly typed field survives narrowing.
      expect(caught.body).toEqual({})
      expect(caught.message).toBe(
        'Postmark API error 422: {"ErrorCode":"406","Message":{"nested":true}}',
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkHttp422' },
      })
    })

    it('treats a 2xx response carrying a non-zero ErrorCode as a refused send', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, { ErrorCode: 300, Message: "Invalid 'From' address." }),
      )

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      const { PostmarkApiError } = await import('../transport.js')

      let caught: unknown
      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }).catch((e: unknown) => {
        caught = e
      })

      if (!(caught instanceof PostmarkApiError)) throw new Error('expected a PostmarkApiError')
      expect(caught.status).toBe(200)
      expect(caught.code).toBe(300)
      expect(caught.message).toBe("Postmark API error 200 (ErrorCode 300): Invalid 'From' address.")
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkHttp200Code300' },
      })
    })

    it('should rethrow a network failure and report it', async () => {
      mockFetch.mockRejectedValue(new Error('fetch failed'))

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')

      await expect(
        sendMail({
          from: 'sender@example.com',
          to: 'recipient@example.com',
          subject: 'Test Subject',
          text: 'Test body',
        }),
      ).rejects.toThrow('fetch failed')
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkError' },
      })
    })

    it('does not report anything when the send succeeds', async () => {
      mockFetch.mockResolvedValue(okResponse())

      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      })

      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('attachments', () => {
    it('base64-encodes Buffer and string content and maps filename/contentType/cid to Name/ContentType/ContentID', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        html: '<img src="cid:logo">',
        attachments: [
          {
            filename: 'report.pdf',
            content: Buffer.from('%PDF-1.4'),
            contentType: 'application/pdf',
          },
          { filename: 'notes.txt', content: 'hello world' },
          {
            filename: 'logo.png',
            content: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
            contentType: 'image/png',
            cid: 'logo',
          },
        ],
      })

      const { body } = lastRequest()
      expect(body.Attachments).toEqual([
        {
          Name: 'report.pdf',
          Content: Buffer.from('%PDF-1.4').toString('base64'),
          ContentType: 'application/pdf',
        },
        {
          Name: 'notes.txt',
          Content: Buffer.from('hello world', 'utf-8').toString('base64'),
          // No contentType on the message → the generic binary type.
          ContentType: 'application/octet-stream',
        },
        {
          Name: 'logo.png',
          Content: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64'),
          ContentType: 'image/png',
          // Postmark's ContentID is the same `cid:` string the HTML references.
          ContentID: 'cid:logo',
        },
      ])
    })

    it('keeps a cid that already carries the cid: scheme as it is', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        html: '<img src="cid:logo">',
        attachments: [
          {
            filename: 'a.png',
            content: Buffer.from('a'),
            contentType: 'image/png',
            cid: 'cid:logo',
          },
          {
            filename: 'b.png',
            content: Buffer.from('b'),
            contentType: 'image/png',
            cid: 'CID:two',
          },
        ],
      })

      const attachments = lastRequest().body.Attachments as { ContentID?: string }[]
      expect(attachments.map((a) => a.ContentID)).toEqual(['cid:logo', 'CID:two'])
    })

    it('honors the attachment encoding for string content (base64 input is passed through)', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')

      const alreadyBase64 = Buffer.from('binary payload').toString('base64')
      await sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
        attachments: [
          { filename: 'blob.dat', content: alreadyBase64, encoding: 'base64' },
          { filename: 'hex.dat', content: '68656c6c6f', encoding: 'hex' },
          { filename: 'odd.txt', content: 'plain', encoding: 'not-an-encoding' },
        ],
      })

      const { body } = lastRequest()
      expect(body.Attachments).toEqual([
        { Name: 'blob.dat', Content: alreadyBase64, ContentType: 'application/octet-stream' },
        {
          Name: 'hex.dat',
          Content: Buffer.from('hello').toString('base64'),
          ContentType: 'application/octet-stream',
        },
        {
          Name: 'odd.txt',
          Content: Buffer.from('plain', 'utf-8').toString('base64'),
          ContentType: 'application/octet-stream',
        },
      ])
    })

    it('throws for stream attachments before any request is made', async () => {
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      const { Readable } = await import('node:stream')

      await expect(
        sendMail({
          from: 'sender@example.com',
          to: 'recipient@example.com',
          subject: 'Test Subject',
          text: 'Test body',
          attachments: [{ filename: 'stream.txt', content: Readable.from(['chunk']) }],
        }),
      ).rejects.toThrow('Stream attachments are not supported by the Postmark provider')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'prepare',
        error: { name: 'EmailConfigurationOrMessageError' },
      })
    })
  })

  describe('sender resolution', () => {
    it('refuses an empty from before any request is made, naming the fix', async () => {
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')

      for (const from of ['', '   ', { name: 'Nobody', address: '  ' }]) {
        let caught: unknown
        await sendMail({
          from,
          to: 'recipient@example.com',
          subject: 'Test Subject',
          text: 'Test body',
        }).catch((e: unknown) => {
          caught = e
        })

        expect(caught).toBeInstanceOf(TypeError)
        expect((caught as Error).message).toContain('no from address')
        expect((caught as Error).message).toContain('Sender Signature')
        // A message problem, not missing configuration: no 503 tag.
        expect((caught as { statusCode?: unknown }).statusCode).toBeUndefined()
      }
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).toHaveBeenCalledTimes(3)
      expect(trackBondFailure).toHaveBeenLastCalledWith({
        bond: 'emails-postmark',
        operation: 'prepare',
        error: { name: 'EmailConfigurationOrMessageError' },
      })
    })
  })

  describe('message stream (POSTMARK_MESSAGE_STREAM)', () => {
    it('sends no MessageStream when POSTMARK_MESSAGE_STREAM is unset (Postmark defaults to outbound)', async () => {
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().body).not.toHaveProperty('MessageStream')
    })

    it('sends POSTMARK_MESSAGE_STREAM as MessageStream, trimmed', async () => {
      process.env.POSTMARK_MESSAGE_STREAM = '  broadcasts  '
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().body.MessageStream).toBe('broadcasts')
    })

    it('ignores a blank POSTMARK_MESSAGE_STREAM', async () => {
      process.env.POSTMARK_MESSAGE_STREAM = '   '
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().body).not.toHaveProperty('MessageStream')
    })

    it('honors POSTMARK_MESSAGE_STREAM resolved AFTER import (late secrets)', async () => {
      const { sendMail } = await import('../sendMail.js')

      process.env.POSTMARK_MESSAGE_STREAM = 'late-stream'
      mockFetch.mockResolvedValue(okResponse('msg-1'))
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().body.MessageStream).toBe('late-stream')
    })

    it("lets a direct client request's own MessageStream win over the environment", async () => {
      process.env.POSTMARK_MESSAGE_STREAM = 'from-env'
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { getClient } = await import('../transport.js')
      await getClient().send({
        From: 'a@x.com',
        To: 'b@y.com',
        Subject: 'Hi',
        TextBody: 'x',
        MessageStream: 'from-request',
      })

      expect(lastRequest().body.MessageStream).toBe('from-request')
    })

    it('falls back to the environment when a direct request names an empty MessageStream', async () => {
      process.env.POSTMARK_MESSAGE_STREAM = 'from-env'
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { getClient } = await import('../transport.js')
      await getClient().send({
        From: 'a@x.com',
        To: 'b@y.com',
        Subject: 'Hi',
        TextBody: 'x',
        MessageStream: '',
      })

      expect(lastRequest().body.MessageStream).toBe('from-env')
    })
  })

  describe('provider', () => {
    it('should implement EmailTransport interface', async () => {
      const { provider } = await import('../provider.js')

      expect(provider).toBeDefined()
      expect(Object.keys(provider)).toEqual(['sendMail'])
      expect(typeof provider.sendMail).toBe('function')
    })

    it('exposes the same sendMail the package exports', async () => {
      const { provider } = await import('../provider.js')
      const { sendMail } = await import('../sendMail.js')

      expect(provider.sendMail).toBe(sendMail)
    })

    it('should have sendMail function that works', async () => {
      mockFetch.mockResolvedValue(okResponse())

      const { provider } = await import('../provider.js')

      const result = await provider.sendMail({
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      })

      expect(result.messageId).toBe('test-message-id')
    })
  })

  describe('transport', () => {
    it('reports a direct client failure once and preserves the vendor error', async () => {
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { getClient } = await import('../transport.js')
      const error = new Error('test delivery failed')
      mockFetch.mockRejectedValueOnce(error)
      await expect(getClient().send({ From: 'a@x', To: 'b@x', Subject: 'hello' })).rejects.toBe(
        error,
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: 'PostmarkError' },
      })
    })

    it('passes custom Headers and the caller-built body through a direct client send', async () => {
      mockFetch.mockResolvedValue(okResponse('direct-1'))

      const { getClient } = await import('../transport.js')
      const result = await getClient().send({
        From: 'a@x.com',
        To: 'b@y.com',
        Subject: 'Hi',
        HtmlBody: '<p>x</p>',
        Headers: [{ Name: 'X-Entity-Ref-ID', Value: 'order-42' }],
      })

      expect(result).toEqual({ status: 200, id: 'direct-1' })
      expect(lastRequest().body).toEqual({
        From: 'a@x.com',
        To: 'b@y.com',
        Subject: 'Hi',
        HtmlBody: '<p>x</p>',
        Headers: [{ Name: 'X-Entity-Ref-ID', Value: 'order-42' }],
      })
    })

    it('rejects CR and LF in addresses and subjects before contacting the vendor', async () => {
      const { sendMail } = await import('../sendMail.js')
      const message = { from: 'one@example.com', to: 'two@example.com', subject: 'hi' }
      for (const fields of [
        { from: 'a\nb@example.com' },
        { to: 'a\rb' },
        { cc: ['ok@example.com', 'a\nb'] },
        { bcc: 'a\r\nb' },
        { replyTo: { address: 'a\nb' } },
        { subject: 'a\r\nb' },
      ]) {
        await expect(sendMail({ ...message, ...fields })).rejects.toThrow('one line')
      }
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rejects CR and LF in custom header names and values before contacting the vendor', async () => {
      const { getClient } = await import('../transport.js')
      const request = { From: 'a@x.com', To: 'b@y.com', Subject: 'Hi', TextBody: 'x' }
      for (const header of [
        { Name: 'X-Test\r\nBcc', Value: 'victim@example.com' },
        { Name: 'X-Test', Value: 'ok\nBcc: victim@example.com' },
      ]) {
        await expect(getClient().send({ ...request, Headers: [header] })).rejects.toThrow(
          'one line',
        )
      }
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('records a missing token without forwarding the email in telemetry', async () => {
      delete process.env.POSTMARK_SERVER_TOKEN
      const { trackBondFailure } = await import('@molecule/api-analytics')
      const { sendMail } = await import('../sendMail.js')
      await expect(sendMail({ from: 'a@x', to: 'b@x', subject: 'private' })).rejects.toThrow(
        'POSTMARK_SERVER_TOKEN',
      )
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-postmark',
        operation: 'prepare',
        error: { name: 'EmailConfigurationOrMessageError' },
      })
    })

    it('should export getClient', async () => {
      const { getClient } = await import('../transport.js')

      expect(getClient).toBeDefined()
      expect(typeof getClient).toBe('function')
      const client = getClient()
      expect(typeof client.send).toBe('function')
      expect(getClient()).toBe(client)
    })

    it('tags a missing token as a config-missing 503 when the client is used directly', async () => {
      delete process.env.POSTMARK_SERVER_TOKEN
      const { getClient } = await import('../transport.js')

      let caught: unknown
      await getClient()
        .send({ From: 'a@x.com', To: 'b@y.com', Subject: 'Hi' })
        .catch((e: unknown) => {
          caught = e
        })

      expect((caught as { message?: string }).message).toContain('POSTMARK_SERVER_TOKEN is not set')
      expect((caught as { statusCode?: number }).statusCode).toBe(503)
      expect((caught as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('lazy configuration (env read at send time, not import)', () => {
    it('does NOT touch fetch or the environment at import time', async () => {
      delete process.env.POSTMARK_SERVER_TOKEN
      const { getClient } = await import('../transport.js')

      // Importing / obtaining the client must not read env or make a request.
      getClient()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('honors POSTMARK_SERVER_TOKEN resolved AFTER import (late secrets), not the import-time value', async () => {
      // Simulate late secrets resolution: the token is ABSENT when the bond is
      // imported and only lands in process.env afterwards (a secrets bond
      // resolving at startup). The send must use the value present at send
      // time — never the empty import-time value.
      delete process.env.POSTMARK_SERVER_TOKEN
      const { sendMail } = await import('../sendMail.js')

      process.env.POSTMARK_SERVER_TOKEN = 'late-resolved-token'
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(lastRequest().headers.get('x-postmark-server-token')).toBe('late-resolved-token')
    })

    it('honors POSTMARK_BASE_URL resolved AFTER import (late secrets)', async () => {
      delete process.env.POSTMARK_BASE_URL
      const { sendMail } = await import('../sendMail.js')

      process.env.POSTMARK_BASE_URL = 'https://late-broker.example.com/'
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().url).toBe('https://late-broker.example.com/email')
    })

    it('keeps a path prefix in POSTMARK_BASE_URL and trims every trailing slash', async () => {
      process.env.POSTMARK_BASE_URL = 'https://broker.example.com/postmark//'
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().url).toBe('https://broker.example.com/postmark/email')
    })

    it('tags the missing-token error as a config-missing 503 (statusCode + errorKey)', async () => {
      // The API middleware (classifyTaggedError) maps this to a clean 503 +
      // 'config.notConfigured' instead of an opaque Postmark 401.
      delete process.env.POSTMARK_SERVER_TOKEN
      const { sendMail } = await import('../sendMail.js')
      let caught: unknown
      await sendMail({ from: 'a@x', to: 'test@test.com', subject: 'Test' }).catch((e: unknown) => {
        caught = e
      })
      expect((caught as { message?: string }).message).toContain('POSTMARK_SERVER_TOKEN is not set')
      // The message carries the registered definition's setup URL.
      expect((caught as { message?: string }).message).toContain(
        'https://account.postmarkapp.com/servers',
      )
      expect((caught as { statusCode?: number }).statusCode).toBe(503)
      expect((caught as { errorKey?: string }).errorKey).toBe('config.notConfigured')
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('uses the default base URL when POSTMARK_BASE_URL is missing or empty', async () => {
      process.env.POSTMARK_BASE_URL = ''
      mockFetch.mockResolvedValue(okResponse('msg-1'))

      const { sendMail } = await import('../sendMail.js')
      await sendMail({ from: 'a@x.com', to: 'b@y.com', subject: 'Hi', text: 'x' })

      expect(lastRequest().url).toBe('https://api.postmarkapp.com/email')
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
        '@molecule/api-emails-postmark is SERVER-ONLY',
      )
    })
  })

  describe('index exports', () => {
    it('should export all expected items', async () => {
      const exports = await import('../index.js')

      expect(exports.sendMail).toBeDefined()
      expect(exports.provider).toBeDefined()
      expect(exports.getClient).toBeDefined()
      expect(exports.PostmarkApiError).toBeDefined()
      expect(exports.POSTMARK_DEFAULT_BASE_URL).toBe('https://api.postmarkapp.com')
      expect(exports.emailsPostmarkSecretDefinitions.map((d) => d.key)).toEqual([
        'POSTMARK_SERVER_TOKEN',
        'POSTMARK_MESSAGE_STREAM',
        'POSTMARK_BASE_URL',
      ])
    })

    it('exports only runtime values the bond documents', async () => {
      const exports = await import('../index.js')

      expect(Object.keys(exports).sort()).toEqual([
        'POSTMARK_DEFAULT_BASE_URL',
        'PostmarkApiError',
        'emailsPostmarkSecretDefinitions',
        'getClient',
        'provider',
        'sendMail',
      ])
    })

    it('gives every secret definition a description, help URL and example', async () => {
      const { emailsPostmarkSecretDefinitions } = await import('../index.js')

      for (const definition of emailsPostmarkSecretDefinitions) {
        expect(definition.description).toContain(' — ')
        expect(definition.helpUrl).toMatch(/^https:\/\//)
        expect(definition.example).toBeTruthy()
      }
      expect(emailsPostmarkSecretDefinitions.map((d) => d.required)).toEqual([true, false, false])
    })

    it('registers the Postmark secrets in the @molecule/api-secrets registry when the barrel is imported', async () => {
      await import('../index.js')
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      expect(getSecretDefinition('POSTMARK_SERVER_TOKEN')?.required).toBe(true)
      expect(getSecretDefinition('POSTMARK_MESSAGE_STREAM')?.required).toBe(false)
      expect(getSecretDefinition('POSTMARK_BASE_URL')?.required).toBe(false)
    })

    it('registers the secrets when only the transport module is imported', async () => {
      await import('../transport.js')
      const { getSecretDefinition } = await import('@molecule/api-secrets')
      expect(getSecretDefinition('POSTMARK_SERVER_TOKEN')).toBeDefined()
    })
  })
})
