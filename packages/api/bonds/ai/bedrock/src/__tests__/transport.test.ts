/**
 * Tests for the Bedrock HTTP transport: lazy configuration, URLs, signing on
 * the wire, error mapping and failure telemetry.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { BEDROCK_DEFAULT_BASE_URL } from '../constants.js'
import { BedrockApiError } from '../errors.js'
import { signAwsRequest } from '../sigv4.js'
import {
  bedrockFetch,
  converseUrl,
  parseErrorBody,
  resolveBaseUrl,
  resolveCredentials,
  resolveRegion,
} from '../transport.js'
import {
  fetchCall,
  jsonResponse,
  mockFetch,
  setupEnvironment,
  TEST_ACCESS_KEY_ID,
  TEST_SECRET_ACCESS_KEY,
} from './helpers.js'

const mockTrack = vi.mocked(trackBondFailure)
const credentials = { accessKeyId: TEST_ACCESS_KEY_ID, secretAccessKey: TEST_SECRET_ACCESS_KEY }
const url = converseUrl(BEDROCK_DEFAULT_BASE_URL, 'amazon.nova-lite-v1:0', false)

let restore: () => void
beforeEach(() => {
  vi.resetAllMocks()
  restore = setupEnvironment()
})
afterEach(() => {
  vi.useRealTimers()
  restore()
})

describe('resolveCredentials', () => {
  it('reads the key pair and session token from the environment on each call', () => {
    expect(resolveCredentials({}, 'chat')).toEqual(credentials)
    process.env.AWS_SESSION_TOKEN = 'session-token'
    process.env.AWS_ACCESS_KEY_ID = 'AKIALATER'
    expect(resolveCredentials({}, 'chat')).toEqual({
      accessKeyId: 'AKIALATER',
      secretAccessKey: TEST_SECRET_ACCESS_KEY,
      sessionToken: 'session-token',
    })
  })

  it('prefers config values, and never mixes a config key with an env session token', () => {
    process.env.AWS_SESSION_TOKEN = 'env-token'
    expect(
      resolveCredentials({ accessKeyId: 'AKIACFG', secretAccessKey: 'cfg-secret' }, 'chat'),
    ).toEqual({
      accessKeyId: 'AKIACFG',
      secretAccessKey: 'cfg-secret',
    })
    expect(
      resolveCredentials(
        { accessKeyId: 'AKIACFG', secretAccessKey: 'cfg-secret', sessionToken: 'cfg-token' },
        'chat',
      ),
    ).toEqual({ accessKeyId: 'AKIACFG', secretAccessKey: 'cfg-secret', sessionToken: 'cfg-token' })
  })

  it('throws the tagged config-missing error naming AWS_ACCESS_KEY_ID', () => {
    delete process.env.AWS_ACCESS_KEY_ID
    let caught: unknown
    try {
      resolveCredentials({}, 'chat')
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect((caught as Error).message).toMatch(
      /^AWS_ACCESS_KEY_ID is not set — Amazon Bedrock AI chat is disabled\./,
    )
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockNotConfigured' },
    })
  })

  it('throws the tagged config-missing error naming AWS_SECRET_ACCESS_KEY', () => {
    delete process.env.AWS_SECRET_ACCESS_KEY
    expect(() => resolveCredentials({}, 'chat')).toThrow(/AWS_SECRET_ACCESS_KEY is not set/)
  })
})

describe('resolveRegion', () => {
  it('prefers the override, then BEDROCK_REGION, then AWS_REGION, then us-east-1', () => {
    expect(resolveRegion()).toBe('us-east-1')
    process.env.AWS_REGION = 'eu-west-1'
    expect(resolveRegion()).toBe('eu-west-1')
    process.env.BEDROCK_REGION = 'us-west-2'
    expect(resolveRegion()).toBe('us-west-2')
    expect(resolveRegion('ap-southeast-2')).toBe('ap-southeast-2')
    expect(resolveRegion('us-gov-west-1')).toBe('us-gov-west-1')
  })

  it('refuses a value that is not a region name (it becomes part of the host)', () => {
    expect(() => resolveRegion('evil.example.com/x')).toThrow(/is not an AWS region name/)
    expect(() => resolveRegion('US-EAST-1')).toThrow(/is not an AWS region name/)
  })
})

describe('resolveBaseUrl / converseUrl', () => {
  it('builds the regional endpoint, including the China partition', () => {
    expect(resolveBaseUrl(undefined, 'us-east-1')).toBe(BEDROCK_DEFAULT_BASE_URL)
    expect(resolveBaseUrl(undefined, 'eu-central-1')).toBe(
      'https://bedrock-runtime.eu-central-1.amazonaws.com',
    )
    expect(resolveBaseUrl(undefined, 'cn-north-1')).toBe(
      'https://bedrock-runtime.cn-north-1.amazonaws.com.cn',
    )
  })

  it('honors BEDROCK_BASE_URL and a config override, trimming trailing slashes', () => {
    process.env.BEDROCK_BASE_URL = 'https://vpce-123.bedrock-runtime.us-east-1.vpce.amazonaws.com/'
    expect(resolveBaseUrl(undefined, 'us-east-1')).toBe(
      'https://vpce-123.bedrock-runtime.us-east-1.vpce.amazonaws.com',
    )
    expect(resolveBaseUrl('https://proxy.example.com/bedrock//', 'us-east-1')).toBe(
      'https://proxy.example.com/bedrock',
    )
  })

  it('encodes the model id as one path segment', () => {
    expect(converseUrl('https://h', 'amazon.nova-lite-v1:0', false)).toBe(
      'https://h/model/amazon.nova-lite-v1%3A0/converse',
    )
    expect(
      converseUrl('https://h', 'arn:aws:bedrock:us-east-1:1:inference-profile/us.x', true),
    ).toBe(
      'https://h/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A1%3Ainference-profile%2Fus.x/converse-stream',
    )
  })
})

describe('parseErrorBody', () => {
  it('reads message / Message and __type, tolerating non-JSON bodies', () => {
    expect(parseErrorBody('{"message":"bad","__type":"x#ValidationException"}')).toEqual({
      message: 'bad',
      type: 'x#ValidationException',
    })
    expect(parseErrorBody('{"Message":"denied"}')).toEqual({ message: 'denied' })
    expect(parseErrorBody('{"other":1}')).toBeUndefined()
    expect(parseErrorBody('[1]')).toBeUndefined()
    expect(parseErrorBody('<html>')).toBeUndefined()
    expect(parseErrorBody('')).toBeUndefined()
  })
})

describe('bedrockFetch', () => {
  it('POSTs the exact body, signed, with redirect: error', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-17T10:20:30Z'))
    mockFetch.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    const body = JSON.stringify({ messages: [] })

    const response = await bedrockFetch({
      operation: 'chat',
      url,
      body,
      credentials: { ...credentials, sessionToken: 'tok' },
      region: 'us-east-1',
      headers: { 'x-mol-request-id': 'r-1' },
    })

    expect(response.status).toBe(200)
    const call = fetchCall()
    expect(call.url).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/model/amazon.nova-lite-v1%3A0/converse',
    )
    expect(call.init.method).toBe('POST')
    expect(call.init.redirect).toBe('error')
    expect(call.init.body).toBe(body)
    expect(call.headers).toEqual(
      signAwsRequest(
        {
          method: 'POST',
          url,
          headers: { 'content-type': 'application/json', 'x-mol-request-id': 'r-1' },
          body,
        },
        {
          credentials: { ...credentials, sessionToken: 'tok' },
          region: 'us-east-1',
          service: 'bedrock',
          date: new Date('2026-12-17T10:20:30Z'),
        },
      ),
    )
    expect(call.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/20261217\/us-east-1\/bedrock\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-mol-request-id, Signature=[0-9a-f]{64}$/,
    )
    expect(call.headers['x-amz-security-token']).toBe('tok')
    expect(mockTrack).not.toHaveBeenCalled()
  })

  it('throws BedrockApiError (status, code, body) and reports it, untagged', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        400,
        { message: 'Malformed input request' },
        {
          'x-amzn-errortype':
            'ValidationException:http://internal.amazon.com/coral/com.amazon.bedrock/',
        },
      ),
    )

    const error = await bedrockFetch({
      operation: 'chat',
      url,
      body: '{}',
      credentials,
      region: 'us-east-1',
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(BedrockApiError)
    expect(error).toMatchObject({
      name: 'BedrockApiError',
      status: 400,
      code: 'ValidationException',
      body: { message: 'Malformed input request' },
      message: 'Amazon Bedrock API error 400 (ValidationException): Malformed input request',
    })
    expect(error).not.toHaveProperty('statusCode')
    expect(error).not.toHaveProperty('errorKey')
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockHttp400' },
      detail: 'ValidationException',
    })
  })

  it('reads the error type from the body __type and the retry-after header', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(
        429,
        {
          message: 'Too many requests',
          __type: 'com.amazon.coral.availability#ThrottlingException',
        },
        { 'retry-after': '7' },
      ),
    )
    const error = await bedrockFetch({
      operation: 'chat',
      url,
      body: '{}',
      credentials,
      region: 'us-east-1',
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 429, code: 'ThrottlingException', retryAfterSeconds: 7 })
  })

  it('keeps a non-JSON error body in the message', async () => {
    mockFetch.mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }))
    const error = await bedrockFetch({
      operation: 'chat',
      url,
      body: '{}',
      credentials,
      region: 'us-east-1',
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
    expect((error as Error).message).toBe(
      'Amazon Bedrock API error 502: <html>502 Bad Gateway</html>',
    )
  })

  it('reports a network failure and rethrows it', async () => {
    const failure = new TypeError('fetch failed')
    mockFetch.mockRejectedValueOnce(failure)
    await expect(
      bedrockFetch({ operation: 'chat', url, body: '{}', credentials, region: 'us-east-1' }),
    ).rejects.toBe(failure)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockNetworkError' },
    })
  })

  it('reports the bond deadline as a timeout', async () => {
    const deadline = AbortSignal.abort(new DOMException('timed out', 'TimeoutError'))
    mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))
    await expect(
      bedrockFetch({
        operation: 'chat',
        url,
        body: '{}',
        credentials,
        region: 'us-east-1',
        deadline,
      }),
    ).rejects.toThrow('timed out')
    expect(mockFetch.mock.calls[0][1]?.signal).toBe(deadline)
    expect(mockTrack).toHaveBeenCalledWith({
      bond: 'ai-bedrock',
      operation: 'chat',
      error: { name: 'BedrockTimeout' },
    })
  })

  it("does not report the caller's own abort", async () => {
    const controller = new AbortController()
    controller.abort()
    mockFetch.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'))
    await expect(
      bedrockFetch({
        operation: 'chat',
        url,
        body: '{}',
        credentials,
        region: 'us-east-1',
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted')
    expect(mockTrack).not.toHaveBeenCalled()
  })
})
