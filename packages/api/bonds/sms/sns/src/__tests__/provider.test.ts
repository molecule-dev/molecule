import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as AnalyticsModule from '@molecule/api-analytics'
import type * as BondModule from '@molecule/api-bond'
import { getSecretDefinition } from '@molecule/api-secrets'
import type { SMSProvider } from '@molecule/api-sms'

import {
  AWS_SNS_API_VERSION,
  AWS_SNS_DEFAULT_BASE_URL,
  AWS_SNS_DEFAULT_REGION,
  AWS_SNS_DEFAULT_TIMEOUT_MS,
  AwsSnsApiError,
  AwsSnsConfigError,
  awsSnsEndpointForRegion,
  createProvider,
  smsSnsSecretDefinitions,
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
/*  Fixtures & helpers                                                 */
/* ------------------------------------------------------------------ */

const mockFetch = vi.fn<typeof fetch>()

/** Every environment variable the bond reads. */
const ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_REGION',
  'AWS_SESSION_TOKEN',
  'AWS_SNS_SENDER_ID',
  'AWS_SNS_SMS_TYPE',
  'AWS_SNS_BASE_URL',
] as const

/** AWS's documented example access key. */
const ACCESS_KEY_ID = 'AKIDEXAMPLE'

/** AWS's documented example secret key. */
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'

/** The fixed signing time (matches the SDK-derived signatures below). */
const NOW = new Date('2026-12-17T10:20:30.456Z')

/** A message with a non-ASCII character and an apostrophe. */
const MESSAGE = `Hello ${String.fromCodePoint(0x2713)} 'x'`

const RECIPIENT = '+15551234567'

const MESSAGE_ID = '567910cd-659e-55d4-8ccb-5aaf14679dc0'

/** The Publish body `send(RECIPIENT, MESSAGE)` produces with no sender or SMS type. */
const PLAIN_BODY =
  'Action=Publish&Version=2010-03-31&PhoneNumber=%2B15551234567&Message=Hello%20%E2%9C%93%20%27x%27'

const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {}

/**
 * Builds an XML `Response`.
 * @param status - HTTP status.
 * @param body - XML body.
 * @returns The response.
 */
const xmlResponse = (status: number, body: string): Response =>
  new Response(body, { status, headers: { 'Content-Type': 'text/xml' } })

/**
 * Builds an SNS `PublishResponse` body.
 * @param messageId - The message id to return.
 * @returns The XML.
 */
const publishXml = (messageId = MESSAGE_ID): string =>
  `<PublishResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/"><PublishResult><MessageId>${messageId}</MessageId></PublishResult><ResponseMetadata><RequestId>req-1</RequestId></ResponseMetadata></PublishResponse>`

/**
 * Builds an SNS `ErrorResponse` body.
 * @param code - The SNS error code.
 * @param message - The SNS error message.
 * @returns The XML.
 */
const errorXml = (code: string, message: string): string =>
  `<ErrorResponse xmlns="https://sns.amazonaws.com/doc/2010-03-31/"><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>req-err</RequestId></ErrorResponse>`

/**
 * Queues one successful Publish response.
 * @param messageId - The message id to return.
 */
const respondPublished = (messageId = MESSAGE_ID): void => {
  mockFetch.mockResolvedValueOnce(xmlResponse(200, publishXml(messageId)))
}

/**
 * The `n`th fetch call, decoded.
 * @param n - Zero-based call index (default: the first call).
 * @returns The URL, init, headers and parsed form body.
 */
const request = (
  n = 0,
): { url: string; init: RequestInit; headers: Record<string, string>; params: URLSearchParams } => {
  const call = mockFetch.mock.calls[n]
  if (!call) throw new Error(`fetch call ${n} was not made`)
  const [url, init = {}] = call
  const body = typeof init.body === 'string' ? init.body : ''
  return {
    url: String(url),
    init,
    headers: (init.headers ?? {}) as Record<string, string>,
    params: new URLSearchParams(body),
  }
}

/**
 * The message attributes of a Publish body, as `name → value`.
 * @param params - The parsed form body.
 * @returns The attributes.
 */
const messageAttributes = (params: URLSearchParams): Record<string, string> => {
  const attributes: Record<string, string> = {}
  for (let n = 1; params.has(`MessageAttributes.entry.${n}.Name`); n += 1) {
    const name = params.get(`MessageAttributes.entry.${n}.Name`) ?? ''
    expect(params.get(`MessageAttributes.entry.${n}.Value.DataType`)).toBe('String')
    attributes[name] = params.get(`MessageAttributes.entry.${n}.Value.StringValue`) ?? ''
  }
  return attributes
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('fetch', mockFetch)
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.AWS_ACCESS_KEY_ID = ACCESS_KEY_ID
  process.env.AWS_SECRET_ACCESS_KEY = SECRET_ACCESS_KEY
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

/* ------------------------------------------------------------------ */
/*  Tests                                                              */
/* ------------------------------------------------------------------ */

describe('@molecule/api-sms-sns', () => {
  describe('exports', () => {
    it('exposes the default endpoint, region, API version and timeout', () => {
      expect(AWS_SNS_DEFAULT_REGION).toBe('us-east-1')
      expect(AWS_SNS_DEFAULT_BASE_URL).toBe('https://sns.us-east-1.amazonaws.com')
      expect(awsSnsEndpointForRegion(AWS_SNS_DEFAULT_REGION)).toBe(AWS_SNS_DEFAULT_BASE_URL)
      expect(AWS_SNS_API_VERSION).toBe('2010-03-31')
      expect(AWS_SNS_DEFAULT_TIMEOUT_MS).toBe(30_000)
    })

    it('builds regional endpoints, including the China partition', () => {
      expect(awsSnsEndpointForRegion('eu-west-1')).toBe('https://sns.eu-west-1.amazonaws.com')
      expect(awsSnsEndpointForRegion('cn-north-1')).toBe('https://sns.cn-north-1.amazonaws.com.cn')
    })

    it('returns a provider with the full SMSProvider shape', () => {
      const provider: SMSProvider = createProvider()
      expect(typeof provider.send).toBe('function')
      expect(typeof provider.sendBulk).toBe('function')
      expect(typeof provider.getStatus).toBe('function')
    })

    it('registers its secret definitions at import time', () => {
      for (const definition of smsSnsSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
        expect(definition.description).toContain(' — ')
      }
      expect(smsSnsSecretDefinitions.map((d) => [d.key, d.required])).toEqual([
        ['AWS_ACCESS_KEY_ID', true],
        ['AWS_SECRET_ACCESS_KEY', true],
        ['AWS_REGION', true],
        ['AWS_SESSION_TOKEN', false],
        ['AWS_SNS_SENDER_ID', false],
        ['AWS_SNS_SMS_TYPE', false],
        ['AWS_SNS_BASE_URL', false],
      ])
      expect(getSecretDefinition('AWS_REGION')?.default).toBe('us-east-1')
    })
  })

  describe('createProvider', () => {
    it('reads nothing and calls nothing at bond time, even with no credentials', () => {
      delete process.env.AWS_ACCESS_KEY_ID
      delete process.env.AWS_SECRET_ACCESS_KEY
      expect(() => createProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects timeoutMs %s with a RangeError',
      (timeoutMs) => {
        expect(() => createProvider({ timeoutMs })).toThrow(RangeError)
      },
    )
  })

  describe('send', () => {
    it('signs and POSTs a Publish request to the regional SNS endpoint', async () => {
      respondPublished()

      const result = await createProvider().send(RECIPIENT, MESSAGE)

      expect(result).toEqual({ id: MESSAGE_ID, status: 'queued', to: RECIPIENT })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      const { url, init, headers } = request()
      expect(url).toBe('https://sns.us-east-1.amazonaws.com/')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(init.body).toBe(PLAIN_BODY)
      expect(headers).toEqual({
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
        'X-Amz-Date': '20261217T102030Z',
        Authorization:
          'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261217/us-east-1/sns/aws4_request, ' +
          'SignedHeaders=content-type;host;x-amz-date, ' +
          'Signature=c17d42598c881db67c27e5b8a7936ca6a332a294212b38ce82e6faff339cff20',
      })
    })

    it('uses AWS_REGION for the endpoint and signature, and sends AWS_SESSION_TOKEN', async () => {
      process.env.AWS_REGION = 'eu-west-1'
      process.env.AWS_SESSION_TOKEN = 'FQoGZXIvYXdzE//token+/='
      respondPublished()

      await createProvider().send(RECIPIENT, MESSAGE)

      const { url, headers } = request()
      expect(url).toBe('https://sns.eu-west-1.amazonaws.com/')
      expect(headers['X-Amz-Security-Token']).toBe('FQoGZXIvYXdzE//token+/=')
      expect(headers.Authorization).toBe(
        'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261217/eu-west-1/sns/aws4_request, ' +
          'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token, ' +
          'Signature=d4b16c27a9765ae7a7597c182c72c032d907f476504830ac62e94ed61dded8cf',
      )
    })

    it('uses the China partition endpoint for cn- regions', async () => {
      process.env.AWS_REGION = 'cn-northwest-1'
      respondPublished()

      await createProvider().send(RECIPIENT, MESSAGE)

      expect(request().url).toBe('https://sns.cn-northwest-1.amazonaws.com.cn/')
      expect(request().headers.Authorization).toContain('/cn-northwest-1/sns/aws4_request')
    })

    it('sends no message attributes when no sender or SMS type is configured', async () => {
      respondPublished()

      await createProvider().send(RECIPIENT, MESSAGE)

      const { params } = request()
      expect([...params.keys()]).toEqual(['Action', 'Version', 'PhoneNumber', 'Message'])
      expect(params.get('Action')).toBe('Publish')
      expect(params.get('Version')).toBe('2010-03-31')
      expect(params.get('PhoneNumber')).toBe(RECIPIENT)
      expect(params.get('Message')).toBe(MESSAGE)
    })

    it('sends AWS_SNS_SENDER_ID and AWS_SNS_SMS_TYPE as message attributes', async () => {
      process.env.AWS_SNS_SENDER_ID = 'MyApp'
      process.env.AWS_SNS_SMS_TYPE = 'Transactional'
      respondPublished()

      await createProvider().send(RECIPIENT, MESSAGE)

      const { params } = request()
      expect(params.get('MessageAttributes.entry.1.Name')).toBe('AWS.SNS.SMS.SenderID')
      expect(params.get('MessageAttributes.entry.2.Name')).toBe('AWS.SNS.SMS.SMSType')
      expect(messageAttributes(params)).toEqual({
        'AWS.SNS.SMS.SenderID': 'MyApp',
        'AWS.SNS.SMS.SMSType': 'Transactional',
      })
    })

    it('sends an E.164 sender as the origination number', async () => {
      process.env.AWS_SNS_SENDER_ID = '+15550001111'
      respondPublished()

      await createProvider().send(RECIPIENT, MESSAGE)

      expect(messageAttributes(request().params)).toEqual({
        'AWS.MM.SMS.OriginationNumber': '+15550001111',
      })
    })

    it('lets options.from and options.smsType override config and env', async () => {
      process.env.AWS_SNS_SENDER_ID = 'EnvSender'
      process.env.AWS_SNS_SMS_TYPE = 'Transactional'
      respondPublished()
      respondPublished()
      const provider = createProvider({ senderId: 'CfgSender', smsType: 'Transactional' })

      await provider.send(RECIPIENT, MESSAGE, { from: 'Shop', smsType: 'Promotional' })
      await provider.send(RECIPIENT, MESSAGE, { from: '+15550002222' })

      expect(messageAttributes(request(0).params)).toEqual({
        'AWS.SNS.SMS.SenderID': 'Shop',
        'AWS.SNS.SMS.SMSType': 'Promotional',
      })
      expect(messageAttributes(request(1).params)).toEqual({
        'AWS.MM.SMS.OriginationNumber': '+15550002222',
        'AWS.SNS.SMS.SMSType': 'Transactional',
      })
    })

    it('prefers config.senderId and config.smsType over env', async () => {
      process.env.AWS_SNS_SENDER_ID = 'EnvSender'
      process.env.AWS_SNS_SMS_TYPE = 'Transactional'
      respondPublished()

      await createProvider({ senderId: 'CfgSender', smsType: 'Promotional' }).send(
        RECIPIENT,
        MESSAGE,
      )

      expect(messageAttributes(request().params)).toEqual({
        'AWS.SNS.SMS.SenderID': 'CfgSender',
        'AWS.SNS.SMS.SMSType': 'Promotional',
      })
    })

    it('accepts the SMS type in any letter case', async () => {
      process.env.AWS_SNS_SMS_TYPE = ' promotional '
      respondPublished()

      await createProvider().send(RECIPIENT, MESSAGE)

      expect(messageAttributes(request().params)).toEqual({ 'AWS.SNS.SMS.SMSType': 'Promotional' })
    })

    it('round-trips form-sensitive characters in the message', async () => {
      const text = 'a+b=c&d e%f/g?h#i\nline2'
      respondPublished()

      await createProvider().send(RECIPIENT, text)

      const body = String(request().init.body)
      expect(body).toContain('Message=a%2Bb%3Dc%26d%20e%25f%2Fg%3Fh%23i%0Aline2')
      expect(request().params.get('Message')).toBe(text)
    })

    it('reads credentials on every call, so a secret resolved after startup is used', async () => {
      delete process.env.AWS_ACCESS_KEY_ID
      const provider = createProvider()
      await expect(provider.send(RECIPIENT, MESSAGE)).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })

      process.env.AWS_ACCESS_KEY_ID = 'AKIALATE'
      respondPublished()
      await provider.send(RECIPIENT, MESSAGE)

      expect(request().headers.Authorization).toContain('Credential=AKIALATE/')
    })

    describe('explicit config', () => {
      it('uses config credentials, region and base URL over env', async () => {
        process.env.AWS_REGION = 'eu-west-1'
        process.env.AWS_SNS_BASE_URL = 'https://env.example.test'
        respondPublished()

        await createProvider({
          accessKeyId: 'AKIACONFIG',
          secretAccessKey: 'config-secret',
          region: 'ap-southeast-2',
          baseUrl: 'https://vpce-1.sns.ap-southeast-2.vpce.amazonaws.com',
        }).send(RECIPIENT, MESSAGE)

        const { url, headers } = request()
        expect(url).toBe('https://vpce-1.sns.ap-southeast-2.vpce.amazonaws.com/')
        expect(headers.Authorization).toContain(
          'Credential=AKIACONFIG/20261217/ap-southeast-2/sns/aws4_request',
        )
      })

      it('never pairs an env session token with a config access key', async () => {
        process.env.AWS_SESSION_TOKEN = 'env-token'
        respondPublished()
        respondPublished()

        await createProvider({ accessKeyId: 'AKIACONFIG', secretAccessKey: 's' }).send(
          RECIPIENT,
          MESSAGE,
        )
        await createProvider({
          accessKeyId: 'ASIACONFIG',
          secretAccessKey: 's',
          sessionToken: 'config-token',
        }).send(RECIPIENT, MESSAGE)

        expect(request(0).headers).not.toHaveProperty('X-Amz-Security-Token')
        expect(request(0).headers.Authorization).not.toContain('x-amz-security-token')
        expect(request(1).headers['X-Amz-Security-Token']).toBe('config-token')
      })
    })

    describe('base URL override', () => {
      it('honors AWS_SNS_BASE_URL while signing for the configured region', async () => {
        process.env.AWS_SNS_BASE_URL = 'http://localhost:4566'
        respondPublished()

        await createProvider().send(RECIPIENT, MESSAGE)

        const { url, headers } = request()
        expect(url).toBe('http://localhost:4566/')
        expect(headers.Authorization).toContain('/us-east-1/sns/aws4_request')
        expect(headers.Authorization).toContain(
          'Signature=074530e7d10ed0e449b125dfc223feda0af0e3010d82d09f8dda73b38dc56309',
        )
      })

      it.each(['not a url', 'ftp://sns.example.test'])(
        'rejects AWS_SNS_BASE_URL %j with AwsSnsConfigError before any request',
        async (baseUrl) => {
          process.env.AWS_SNS_BASE_URL = baseUrl
          await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(AwsSnsConfigError)
          expect(mockFetch).not.toHaveBeenCalled()
        },
      )
    })

    describe('input validation (no request is made)', () => {
      it.each(['5551234567', '+1 555 123 4567', '+0123', '', '+1555123456789012'])(
        'rejects recipient %j that is not E.164',
        async (to) => {
          await expect(createProvider().send(to, MESSAGE)).rejects.toThrow(/E\.164/)
          expect(mockFetch).not.toHaveBeenCalled()
        },
      )

      it.each(['', '   '])('rejects an empty message %j', async (message) => {
        await expect(createProvider().send(RECIPIENT, message)).rejects.toThrow(
          'needs a non-empty message body',
        )
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('rejects options.scheduledAt (SNS cannot schedule SMS)', async () => {
        await expect(
          createProvider().send(RECIPIENT, MESSAGE, { scheduledAt: new Date(Date.now() + 60_000) }),
        ).rejects.toThrow(/cannot schedule SMS/)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('rejects options.callbackUrl (SNS has no per-message callbacks)', async () => {
        await expect(
          createProvider().send(RECIPIENT, MESSAGE, { callbackUrl: 'https://app.test/sms' }),
        ).rejects.toThrow(/callbackUrl is not supported/)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('rejects a phone-number options.from that is not E.164 with a TypeError', async () => {
        const error = await createProvider()
          .send(RECIPIENT, MESSAGE, { from: '555-123-4567' })
          .catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(TypeError)
        expect(String(error)).toContain('options.from "555-123-4567" looks like a phone number')
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('rejects a non-E.164 AWS_SNS_SENDER_ID number with AwsSnsConfigError', async () => {
        process.env.AWS_SNS_SENDER_ID = '15550001111'
        await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(AwsSnsConfigError)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it('rejects an unknown options.smsType with a TypeError', async () => {
        const error = await createProvider()
          .send(RECIPIENT, MESSAGE, { smsType: 'Urgent' as 'Transactional' })
          .catch((caught: unknown) => caught)
        expect(error).toBeInstanceOf(TypeError)
        expect(String(error)).toContain('"Transactional" or "Promotional"')
      })

      it('rejects an unknown AWS_SNS_SMS_TYPE with AwsSnsConfigError', async () => {
        process.env.AWS_SNS_SMS_TYPE = 'Urgent'
        await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(AwsSnsConfigError)
        expect(mockFetch).not.toHaveBeenCalled()
      })

      it.each(['US East', 'us-east1', 'evil.example/x', 'us-east-1.evil.example'])(
        'rejects AWS_REGION %j with AwsSnsConfigError',
        async (region) => {
          process.env.AWS_REGION = region
          await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(AwsSnsConfigError)
          expect(mockFetch).not.toHaveBeenCalled()
        },
      )

      it('rejects a message with an unpaired surrogate with a TypeError', async () => {
        await expect(
          createProvider().send(RECIPIENT, `bad ${String.fromCharCode(0xd800)} text`),
        ).rejects.toThrow(/not valid Unicode/)
        expect(mockFetch).not.toHaveBeenCalled()
      })
    })

    describe('missing secrets', () => {
      it.each(['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'] as const)(
        'throws the tagged config.notConfigured error when %s is missing',
        async (key) => {
          delete process.env[key]

          const error = await createProvider()
            .send(RECIPIENT, MESSAGE)
            .catch((caught: unknown) => caught)

          expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
          expect(String(error)).toContain(key)
          expect(mockFetch).not.toHaveBeenCalled()
          expect(mockTrackBondFailure).not.toHaveBeenCalled()
        },
      )

      it('defaults the region to us-east-1 when AWS_REGION is unset', async () => {
        respondPublished()
        await createProvider().send(RECIPIENT, MESSAGE)
        expect(request().url).toBe(AWS_SNS_DEFAULT_BASE_URL + '/')
      })
    })

    describe('vendor errors', () => {
      it('throws AwsSnsApiError for a 400 ErrorResponse and tracks it without the phone number', async () => {
        mockFetch.mockResolvedValueOnce(
          xmlResponse(
            400,
            errorXml(
              'InvalidParameter',
              `Invalid parameter: PhoneNumber Reason: ${RECIPIENT} is not valid`,
            ),
          ),
        )

        const error = await createProvider()
          .send(RECIPIENT, MESSAGE)
          .catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(AwsSnsApiError)
        const apiError = error as AwsSnsApiError
        expect(apiError.name).toBe('AwsSnsApiError')
        expect(apiError.status).toBe(400)
        expect(apiError.code).toBe('InvalidParameter')
        expect(apiError.body).toEqual({
          type: 'Sender',
          code: 'InvalidParameter',
          message: `Invalid parameter: PhoneNumber Reason: ${RECIPIENT} is not valid`,
          requestId: 'req-err',
        })
        expect(apiError.message).toBe(
          `Amazon SNS API error 400 (InvalidParameter): Invalid parameter: PhoneNumber Reason: ${RECIPIENT} is not valid`,
        )
        // Not tagged: the API middleware must answer 500, not echo SNS's status.
        expect(apiError).not.toHaveProperty('statusCode')
        expect(apiError).not.toHaveProperty('errorKey')

        expect(mockTrackBondFailure).toHaveBeenCalledTimes(1)
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: { name: 'AwsSnsHttp400' },
          detail: 'sns code InvalidParameter',
        })
        expect(JSON.stringify(mockTrackBondFailure.mock.calls)).not.toContain('5551234567')
      })

      it('tracks a 403 signature failure by status and code', async () => {
        mockFetch.mockResolvedValueOnce(
          xmlResponse(
            403,
            errorXml('SignatureDoesNotMatch', 'The request signature we calculated does not match'),
          ),
        )

        await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toMatchObject({
          status: 403,
          code: 'SignatureDoesNotMatch',
        })
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: { name: 'AwsSnsHttp403' },
          detail: 'sns code SignatureDoesNotMatch',
        })
      })

      it('quotes a non-XML 5xx body and tracks it without a code', async () => {
        mockFetch.mockResolvedValueOnce(xmlResponse(502, '<html>Bad Gateway</html>'))

        const error = await createProvider()
          .send(RECIPIENT, MESSAGE)
          .catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(AwsSnsApiError)
        expect((error as AwsSnsApiError).code).toBeUndefined()
        expect((error as AwsSnsApiError).message).toBe(
          'Amazon SNS API error 502: <html>Bad Gateway</html>',
        )
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: { name: 'AwsSnsHttp502' },
        })
      })

      it('reports an empty error body', async () => {
        mockFetch.mockResolvedValueOnce(xmlResponse(503, ''))
        await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(
          'Amazon SNS API error 503: no response body',
        )
      })

      it('keeps a non-identifier error code out of telemetry', async () => {
        mockFetch.mockResolvedValueOnce(xmlResponse(400, errorXml(`bad code ${RECIPIENT}`, 'x')))

        await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(AwsSnsApiError)
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: { name: 'AwsSnsHttp400' },
        })
      })

      it('throws and tracks a 2xx response without a MessageId', async () => {
        mockFetch.mockResolvedValueOnce(xmlResponse(200, '<PublishResponse></PublishResponse>'))

        const error = await createProvider()
          .send(RECIPIENT, MESSAGE)
          .catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(AwsSnsApiError)
        expect((error as AwsSnsApiError).status).toBe(200)
        expect(String(error)).toContain('the response carried no PublishResult MessageId')
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: { name: 'AwsSnsMalformedResponse' },
        })
      })

      it('wraps and tracks a network failure', async () => {
        const networkError = new TypeError('fetch failed')
        mockFetch.mockRejectedValueOnce(networkError)

        const error = await createProvider()
          .send(RECIPIENT, MESSAGE)
          .catch((caught: unknown) => caught)

        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toBe('Amazon SNS send request failed: fetch failed')
        expect((error as Error).cause).toBe(networkError)
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: networkError,
        })
      })

      it('tracks a timeout as a network failure', async () => {
        const timeout = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
        mockFetch.mockRejectedValueOnce(timeout)

        await expect(createProvider({ timeoutMs: 5 }).send(RECIPIENT, MESSAGE)).rejects.toThrow(
          /Amazon SNS send request failed: The operation was aborted due to timeout/,
        )
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: timeout,
        })
      })

      it('tracks a failure while reading the response body', async () => {
        const readError = new Error('socket hang up')
        const response = xmlResponse(200, publishXml())
        vi.spyOn(response, 'text').mockRejectedValueOnce(readError)
        mockFetch.mockResolvedValueOnce(response)

        await expect(createProvider().send(RECIPIENT, MESSAGE)).rejects.toThrow(
          'Amazon SNS send request failed: socket hang up',
        )
        expect(mockTrackBondFailure).toHaveBeenCalledWith({
          bond: 'sms-sns',
          operation: 'send',
          error: readError,
        })
      })
    })
  })

  describe('sendBulk', () => {
    it('sends each message in order and aggregates successes and failures', async () => {
      respondPublished('id-1')
      mockFetch.mockResolvedValueOnce(xmlResponse(400, errorXml('InvalidParameter', 'bad number')))
      respondPublished('id-3')

      const result = await createProvider().sendBulk([
        { to: '+15550000001', message: 'one' },
        { to: '+15550000002', message: 'two' },
        { to: 'not-a-number', message: 'skipped locally' },
        { to: '+15550000004', message: 'four', options: { smsType: 'Promotional' } },
      ])

      expect(result).toEqual({
        results: [
          { id: 'id-1', status: 'queued', to: '+15550000001' },
          { id: '', status: 'failed', to: '+15550000002' },
          { id: '', status: 'failed', to: 'not-a-number' },
          { id: 'id-3', status: 'queued', to: '+15550000004' },
        ],
        total: 4,
        successful: 2,
        failed: 2,
      })
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(request(0).params.get('PhoneNumber')).toBe('+15550000001')
      expect(request(2).params.get('PhoneNumber')).toBe('+15550000004')
      expect(messageAttributes(request(2).params)).toEqual({ 'AWS.SNS.SMS.SMSType': 'Promotional' })
      expect(mockLogger.warn).toHaveBeenCalledTimes(2)
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Amazon SNS SMS send failed for one bulk recipient',
        expect.objectContaining({ index: 1 }),
      )
    })

    it('returns an empty result for an empty batch without calling SNS', async () => {
      await expect(createProvider().sendBulk([])).resolves.toEqual({
        results: [],
        total: 0,
        successful: 0,
        failed: 0,
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rethrows a missing secret instead of failing every recipient quietly', async () => {
      delete process.env.AWS_SECRET_ACCESS_KEY

      await expect(
        createProvider().sendBulk([
          { to: '+15550000001', message: 'one' },
          { to: '+15550000002', message: 'two' },
        ]),
      ).rejects.toMatchObject({ errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('rethrows an invalid setting instead of failing every recipient quietly', async () => {
      process.env.AWS_REGION = 'nowhere'

      await expect(
        createProvider().sendBulk([{ to: '+15550000001', message: 'one' }]),
      ).rejects.toThrow(AwsSnsConfigError)
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('getStatus', () => {
    it('rejects with an actionable error and makes no request', async () => {
      delete process.env.AWS_ACCESS_KEY_ID

      await expect(createProvider().getStatus(MESSAGE_ID)).rejects.toThrow(
        /does not support SMS status polling[\s\S]*CloudWatch Logs/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
      expect(mockTrackBondFailure).not.toHaveBeenCalled()
    })
  })
})
