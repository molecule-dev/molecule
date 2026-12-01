/**
 * Tests for Mailgun email provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

// Mock nodemailer before importing the module
const mockSendMail = vi.fn()
const mockCreateTransport = vi.fn(() => ({
  sendMail: mockSendMail,
}))

vi.mock('nodemailer', () => ({
  default: {
    createTransport: mockCreateTransport,
  },
}))

vi.mock('nodemailer-mailgun-transport', () => ({
  default: vi.fn((config) => config),
}))

vi.mock('@molecule/api-emails', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  // Type exports only, no runtime values needed
}))

describe('Mailgun Email Provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.clearAllMocks()
    process.env = { ...originalEnv }
    process.env.MAILGUN_API_KEY = 'test-mailgun-api-key'
    process.env.MAILGUN_DOMAIN = 'test.mailgun.org'
  })

  afterEach(() => {
    process.env = originalEnv
    vi.resetModules()
  })

  describe('sendMail', () => {
    it('records a sandbox refusal once while keeping the synthetic send result', async () => {
      process.env.MAILGUN_TEST_MODE = 'true'
      const error = { status: 403, details: 'Sandbox recipient is not authorized' }
      mockSendMail.mockRejectedValueOnce(error)
      const { sendMail } = await import('../provider.js')
      const message = Object.freeze({ from: 'a@x', to: 'b@x', subject: 'Hi', 'o:testmode': 'no' })
      await expect(sendMail(message)).resolves.toMatchObject({ response: 'sandbox-test-mode' })
      expect(mockSendMail).toHaveBeenCalledWith(expect.objectContaining({ 'o:testmode': 'yes' }))
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-mailgun',
        operation: 'send',
        error: { name: 'MailgunHttp403' },
      })
    })

    it('quotes structured recipient names and passes only supported message options', async () => {
      mockSendMail.mockResolvedValueOnce({ messageId: 'ok' })
      const { sendMail } = await import('../provider.js')
      const message = {
        from: 'a@x',
        to: { name: 'Doe, Jane', address: 'b@x' },
        subject: 'Hi',
        template: {},
        attachments: [{ filename: 'x', content: 'data', path: 'example' }],
      }
      await sendMail(message)
      const [options] = mockSendMail.mock.lastCall!
      expect(options.to).toBe('"Doe, Jane" <b@x>')
      expect(options).not.toHaveProperty('template')
      expect(options.attachments[0]).not.toHaveProperty('path')
      for (const fields of [{ to: 'a\rb' }, { subject: 'a\nb' }]) {
        await expect(sendMail({ ...message, ...fields })).rejects.toThrow('one line')
      }
      expect(mockSendMail).toHaveBeenCalledOnce()
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'emails-mailgun',
        operation: 'prepare',
        error: { name: 'EmailMessageError' },
      })
    })
    it('should send an email successfully', async () => {
      const mockResult = {
        accepted: ['recipient@example.com'],
        rejected: [],
        messageId: 'test-message-id',
        response: '250 OK',
      }
      mockSendMail.mockResolvedValue(mockResult)

      const { sendMail } = await import('../provider.js')

      const message = {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
        html: '<p>Test body</p>',
      }

      const result = await sendMail(message)

      expect(mockSendMail).toHaveBeenCalledWith(message)
      expect(result).toEqual({
        accepted: ['recipient@example.com'],
        rejected: [],
        messageId: 'test-message-id',
        response: '250 OK',
      })
    })

    it('falls back to the message recipients when the transport reports no accepted list', async () => {
      // The REAL nodemailer-mailgun-transport resolves with the raw mailgun.js
      // response ({ id, message, status } + messageId) — no accepted/rejected.
      // A queued message must still report its recipients as accepted.
      const mockResult = {
        id: '<test-message-id@test.mailgun.org>',
        message: 'Queued. Thank you.',
        status: 200,
        messageId: '<test-message-id@test.mailgun.org>',
      }
      mockSendMail.mockResolvedValue(mockResult)

      const { sendMail } = await import('../provider.js')

      const message = {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        cc: { name: 'CC', address: 'cc@example.com' },
        subject: 'Test Subject',
        text: 'Test body',
      }

      const result = await sendMail(message)

      expect(result.accepted).toEqual(['recipient@example.com', 'cc@example.com'])
      expect(result.rejected).toEqual([])
      expect(result.messageId).toBe('<test-message-id@test.mailgun.org>')
      expect(result.response).toBe('Queued. Thank you.')
    })

    it('should handle send failure', async () => {
      const error = new Error('Mailgun API error')
      mockSendMail.mockRejectedValue(error)

      const { sendMail } = await import('../provider.js')

      const message = {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }

      await expect(sendMail(message)).rejects.toThrow('Mailgun API error')
    })

    it('should handle multiple recipients', async () => {
      const mockResult = {
        accepted: ['recipient1@example.com', 'recipient2@example.com'],
        rejected: ['invalid@example.com'],
        messageId: 'test-message-id',
        response: '250 OK',
      }
      mockSendMail.mockResolvedValue(mockResult)

      const { sendMail } = await import('../provider.js')

      const message = {
        from: 'sender@example.com',
        to: ['recipient1@example.com', 'recipient2@example.com', 'invalid@example.com'],
        subject: 'Test Subject',
        text: 'Test body',
      }

      const result = await sendMail(message)

      expect(result.accepted).toEqual(['recipient1@example.com', 'recipient2@example.com'])
      expect(result.rejected).toEqual(['invalid@example.com'])
    })
  })

  describe('provider', () => {
    it('should implement EmailTransport interface', async () => {
      const { provider } = await import('../provider.js')

      expect(provider).toBeDefined()
      expect(provider.sendMail).toBeDefined()
      expect(typeof provider.sendMail).toBe('function')
    })

    it('should have sendMail function that works', async () => {
      const mockResult = {
        accepted: ['recipient@example.com'],
        rejected: [],
        messageId: 'test-message-id',
        response: '250 OK',
      }
      mockSendMail.mockResolvedValue(mockResult)

      const { provider } = await import('../provider.js')

      const message = {
        from: 'sender@example.com',
        to: 'recipient@example.com',
        subject: 'Test Subject',
        text: 'Test body',
      }

      const result = await provider.sendMail(message)

      expect(result.messageId).toBe('test-message-id')
    })
  })

  describe('transport', () => {
    it('tracks a failure through the raw transport and preserves the vendor error', async () => {
      const error = new Error('test delivery failed')
      mockSendMail.mockRejectedValueOnce(error)
      const { transport } = await import('../provider.js')
      await expect(transport.sendMail({})).rejects.toBe(error)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: 'emails-mailgun',
        operation: 'send',
        error: { name: 'MailgunError' },
      })
    })
    it('should export transport and email', async () => {
      const { transport, email } = await import('../provider.js')

      expect(transport).toBeDefined()
      expect(email).toBeDefined()
      expect(transport).toBe(email)
    })
  })

  describe('environment variable handling', () => {
    it('should throw when MAILGUN_API_KEY is missing', async () => {
      delete process.env.MAILGUN_API_KEY
      vi.resetModules()

      const { sendMail } = await import('../provider.js')

      // Sending should throw because the API key is required
      await expect(
        sendMail({ from: 'sender@example.com', to: 'test@test.com', subject: 'Test' }),
      ).rejects.toThrow('MAILGUN_API_KEY is not set')
    })

    it('tags the missing-key error as a config-missing 503 (statusCode + errorKey)', async () => {
      // The API middleware (classifyTaggedError) maps this to a clean 503 +
      // 'config.notConfigured' instead of an opaque 500.
      delete process.env.MAILGUN_API_KEY
      vi.resetModules()
      const { sendMail } = await import('../provider.js')
      let caught: unknown
      await sendMail({ from: 'sender@example.com', to: 'test@test.com', subject: 'Test' }).catch(
        (e: unknown) => {
          caught = e
        },
      )
      expect((caught as { statusCode?: number }).statusCode).toBe(503)
      expect((caught as { errorKey?: string }).errorKey).toBe('config.notConfigured')
    })
  })

  describe('index exports', () => {
    it('should export all expected items', async () => {
      const exports = await import('../index.js')

      expect(exports.sendMail).toBeDefined()
      expect(exports.provider).toBeDefined()
      expect(exports.transport).toBeDefined()
      expect(exports.email).toBeDefined()
    })
  })

  describe('request timeout', () => {
    it('defaults to 10 s and honours MAILGUN_TIMEOUT_MS', async () => {
      mockSendMail.mockResolvedValue({ accepted: [], rejected: [] })
      const mailgun = vi.mocked((await import('nodemailer-mailgun-transport')).default)
      const { sendMail } = await import('../provider.js')
      await sendMail({
        from: 'sender@example.com',
        to: 'test@test.com',
        subject: 'Test',
        text: 'x',
      })
      expect(mailgun).toHaveBeenLastCalledWith(expect.objectContaining({ timeout: 10_000 }))

      vi.resetModules()
      process.env.MAILGUN_TIMEOUT_MS = '2500'
      const mg2 = vi.mocked((await import('nodemailer-mailgun-transport')).default)
      const mod2 = await import('../provider.js')
      await mod2.sendMail({
        from: 'sender@example.com',
        to: 'test@test.com',
        subject: 'Test',
        text: 'x',
      })
      expect(mg2).toHaveBeenLastCalledWith(expect.objectContaining({ timeout: 2500 }))
      delete process.env.MAILGUN_TIMEOUT_MS
    })
  })

  describe('MAILGUN_API_HOST override', () => {
    it('should pass host to the transport when MAILGUN_API_HOST is set', async () => {
      process.env.MAILGUN_API_HOST = 'api.eu.mailgun.net'
      mockSendMail.mockResolvedValue({ accepted: [], rejected: [] })

      const mailgun = vi.mocked((await import('nodemailer-mailgun-transport')).default)
      const { sendMail } = await import('../provider.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'test@test.com',
        subject: 'Test',
        text: 'x',
      })

      expect(mailgun).toHaveBeenCalledWith(
        expect.objectContaining({
          auth: { api_key: 'test-mailgun-api-key', domain: 'test.mailgun.org' },
          host: 'api.eu.mailgun.net',
        }),
      )
    })

    it('should not set host when MAILGUN_API_HOST is unset', async () => {
      delete process.env.MAILGUN_API_HOST
      mockSendMail.mockResolvedValue({ accepted: [], rejected: [] })

      const mailgun = vi.mocked((await import('nodemailer-mailgun-transport')).default)
      const { sendMail } = await import('../provider.js')

      await sendMail({
        from: 'sender@example.com',
        to: 'test@test.com',
        subject: 'Test',
        text: 'x',
      })

      const opts = mailgun.mock.calls[0][0]
      expect(opts).not.toHaveProperty('host')
      expect(opts).toEqual({
        auth: { api_key: 'test-mailgun-api-key', domain: 'test.mailgun.org' },
        timeout: 10_000,
      })
    })
  })
})
