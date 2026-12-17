import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  callSecretsManager,
  configScope,
  regionalBaseUrl,
  resolveBaseUrl,
  resolveConfig,
  type ResolvedAwsSecretsConfig,
  sanitizeErrorCode,
} from '../client.js'
import { AWS_SECRETS_DEFAULT_BASE_URL, AWS_SECRETS_DEFAULT_REGION } from '../constants.js'
import { AwsSecretsApiError } from '../errors.js'

const mockFetch = vi.fn<typeof fetch>()

const ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_SECRETS_PREFIX',
  'AWS_SECRETS_BUNDLE_ID',
  'AWS_SECRETS_BASE_URL',
] as const

const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

/** Restores the environment variables this file touches. */
function restoreEnv(): void {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

const CONFIG: ResolvedAwsSecretsConfig = {
  baseUrl: 'https://secretsmanager.us-east-1.amazonaws.com',
  region: 'us-east-1',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'super-secret-key' },
  prefix: '',
  bundleSecretId: undefined,
}

/** Captures a rejection so its properties can be inspected. */
async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the promise to reject')
}

describe('client', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    restoreEnv()
  })

  describe('resolveConfig', () => {
    it('reads every setting from the environment when no option is given', () => {
      process.env.AWS_ACCESS_KEY_ID = ' AKIAENV '
      process.env.AWS_SECRET_ACCESS_KEY = 'env-secret'
      process.env.AWS_SESSION_TOKEN = 'env-token'
      process.env.AWS_REGION = 'eu-west-1'
      process.env.AWS_SECRETS_PREFIX = 'myapp/prod/'
      process.env.AWS_SECRETS_BUNDLE_ID = 'myapp/bundle'
      process.env.AWS_SECRETS_BASE_URL = 'http://localhost:4566/'
      expect(resolveConfig({})).toEqual({
        baseUrl: 'http://localhost:4566',
        region: 'eu-west-1',
        credentials: {
          accessKeyId: 'AKIAENV',
          secretAccessKey: 'env-secret',
          sessionToken: 'env-token',
        },
        prefix: 'myapp/prod/',
        bundleSecretId: 'myapp/bundle',
      })
    })

    it('prefers options over the environment', () => {
      process.env.AWS_ACCESS_KEY_ID = 'AKIAENV'
      process.env.AWS_SECRET_ACCESS_KEY = 'env-secret'
      process.env.AWS_REGION = 'eu-west-1'
      const config = resolveConfig({
        accessKeyId: 'AKIAOPT',
        secretAccessKey: 'opt-secret',
        region: 'ap-southeast-2',
        prefix: 'opt/',
      })
      expect(config.credentials).toEqual({ accessKeyId: 'AKIAOPT', secretAccessKey: 'opt-secret' })
      expect(config.region).toBe('ap-southeast-2')
      expect(config.baseUrl).toBe('https://secretsmanager.ap-southeast-2.amazonaws.com')
      expect(config.prefix).toBe('opt/')
      expect(config.bundleSecretId).toBeUndefined()
    })

    it('defaults to us-east-1 and its endpoint', () => {
      const config = resolveConfig({ accessKeyId: 'AKID', secretAccessKey: 'secret' })
      expect(config.region).toBe(AWS_SECRETS_DEFAULT_REGION)
      expect(config.baseUrl).toBe(AWS_SECRETS_DEFAULT_BASE_URL)
      expect(config.prefix).toBe('')
    })

    it.each([
      ['AWS_ACCESS_KEY_ID', { secretAccessKey: 'secret' }],
      ['AWS_SECRET_ACCESS_KEY', { accessKeyId: 'AKID' }],
    ])('throws configNotConfiguredError when %s is missing', (key, options) => {
      const error = (() => {
        try {
          resolveConfig(options)
        } catch (thrown) {
          return thrown
        }
        throw new Error('expected resolveConfig to throw')
      })()
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain(`${key} is not set`)
      expect((error as Error).message).toContain('AWS Secrets Manager access is disabled')
    })

    it('treats blank values as unset', () => {
      process.env.AWS_ACCESS_KEY_ID = '   '
      expect(() => resolveConfig({ secretAccessKey: 'secret' })).toThrow(
        'AWS_ACCESS_KEY_ID is not set',
      )
    })

    it.each(['us-east-1"', 'evil.com/x', 'US-EAST-1', 'useast1'])(
      'rejects the malformed region %j before any request',
      (region) => {
        expect(() => resolveConfig({ accessKeyId: 'AKID', secretAccessKey: 's', region })).toThrow(
          TypeError,
        )
      },
    )
  })

  describe('base URL', () => {
    it('derives regional endpoints, including the China partition', () => {
      expect(regionalBaseUrl('us-gov-west-1')).toBe(
        'https://secretsmanager.us-gov-west-1.amazonaws.com',
      )
      expect(regionalBaseUrl('cn-north-1')).toBe(
        'https://secretsmanager.cn-north-1.amazonaws.com.cn',
      )
    })

    it('keeps an override path and drops trailing slashes', () => {
      expect(
        resolveBaseUrl(
          'https://vpce-123.secretsmanager.us-east-1.vpce.amazonaws.com///',
          'us-east-1',
        ),
      ).toBe('https://vpce-123.secretsmanager.us-east-1.vpce.amazonaws.com')
      expect(resolveBaseUrl('https://proxy.example.com/aws/', 'us-east-1')).toBe(
        'https://proxy.example.com/aws',
      )
    })

    it.each([
      'not a url',
      'ftp://example.com',
      'https://' + 'user:pass' + '@example.com',
      'https://example.com/?x=1',
      'https://example.com/#frag',
    ])('rejects %j without echoing it', (raw) => {
      let error: unknown
      try {
        resolveBaseUrl(raw, 'us-east-1')
      } catch (thrown) {
        error = thrown
      }
      expect(error).toBeInstanceOf(TypeError)
      expect((error as Error).message).not.toContain(raw)
    })
  })

  describe('configScope', () => {
    it('differs per credential, region, prefix and bundle, and holds no plain credential', () => {
      const scope = configScope(CONFIG)
      expect(scope).toMatch(/^[0-9a-f]{64}$/)
      expect(scope).not.toContain(CONFIG.credentials.secretAccessKey)
      expect(configScope({ ...CONFIG })).toBe(scope)
      const variants: ResolvedAwsSecretsConfig[] = [
        { ...CONFIG, region: 'eu-west-1' },
        { ...CONFIG, prefix: 'p/' },
        { ...CONFIG, bundleSecretId: 'b' },
        { ...CONFIG, credentials: { ...CONFIG.credentials, secretAccessKey: 'rotated' } },
        { ...CONFIG, credentials: { ...CONFIG.credentials, sessionToken: 'token' } },
      ]
      for (const variant of variants) expect(configScope(variant)).not.toBe(scope)
    })
  })

  describe('sanitizeErrorCode', () => {
    it('strips namespaces and URI suffixes', () => {
      expect(sanitizeErrorCode('com.amazonaws.secretsmanager#ResourceNotFoundException')).toBe(
        'ResourceNotFoundException',
      )
      expect(
        sanitizeErrorCode('ResourceNotFoundException:http://internal.amazon.com/coral/com.amazon/'),
      ).toBe('ResourceNotFoundException')
      expect(sanitizeErrorCode('ThrottlingException')).toBe('ThrottlingException')
      expect(sanitizeErrorCode(undefined)).toBeUndefined()
      expect(sanitizeErrorCode('')).toBeUndefined()
    })
  })

  describe('callSecretsManager', () => {
    it('POSTs a signed AWS JSON 1.1 request to the endpoint root', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ SecretList: [] }))
      const reply = await callSecretsManager(CONFIG, 'ListSecrets', { MaxResults: 1 })
      expect(reply).toEqual({ SecretList: [] })
      const [url, init] = mockFetch.mock.calls[0] ?? []
      expect(url).toBe('https://secretsmanager.us-east-1.amazonaws.com/')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(init?.body).toBe('{"MaxResults":1}')
      const headers = init?.headers as Record<string, string>
      expect(headers['Content-Type']).toBe('application/x-amz-json-1.1')
      expect(headers['X-Amz-Target']).toBe('secretsmanager.ListSecrets')
      expect(headers['X-Amz-Date']).toMatch(/^\d{8}T\d{6}Z$/)
      expect(headers.Authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/secretsmanager\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/,
      )
      expect(JSON.stringify(init)).not.toContain(CONFIG.credentials.secretAccessKey)
    })

    it('sets a 10 s deadline covering the headers and the body', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockResolvedValueOnce(Response.json({}))
      await callSecretsManager(CONFIG, 'ListSecrets', {})
      expect(timeout).toHaveBeenCalledWith(10_000)
    })

    it('returns undefined for an empty or non-JSON success body', async () => {
      mockFetch.mockResolvedValueOnce(new Response(''))
      expect(await callSecretsManager(CONFIG, 'DeleteSecret', {})).toBeUndefined()
      mockFetch.mockResolvedValueOnce(new Response('<html>'))
      expect(await callSecretsManager(CONFIG, 'DeleteSecret', {})).toBeUndefined()
    })

    it('throws AwsSecretsApiError with status, bare code and body, untagged for the API middleware', async () => {
      mockFetch.mockResolvedValueOnce(
        Response.json(
          {
            __type: 'com.amazonaws.secretsmanager#ResourceNotFoundException',
            message: "Secrets Manager can't find the specified secret.",
          },
          { status: 400 },
        ),
      )
      const error = await rejectionOf(
        callSecretsManager(CONFIG, 'GetSecretValue', { SecretId: 'X' }),
      )
      expect(error).toBeInstanceOf(AwsSecretsApiError)
      expect(error).toMatchObject({
        name: 'AwsSecretsApiError',
        status: 400,
        code: 'ResourceNotFoundException',
        body: {
          __type: 'com.amazonaws.secretsmanager#ResourceNotFoundException',
          message: "Secrets Manager can't find the specified secret.",
        },
      })
      expect((error as Error).message).toBe(
        "AWS Secrets Manager API error 400 (ResourceNotFoundException): Secrets Manager can't find the specified secret.",
      )
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('reads the code from x-amzn-ErrorType and a capitalized Message', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(JSON.stringify({ Message: 'Rate exceeded' }), {
          status: 400,
          headers: { 'x-amzn-ErrorType': 'ThrottlingException:http://internal.amazon.com/' },
        }),
      )
      const error = await rejectionOf(callSecretsManager(CONFIG, 'GetSecretValue', {}))
      expect(error).toMatchObject({ code: 'ThrottlingException', status: 400 })
      expect((error as Error).message).toContain('Rate exceeded')
    })

    it('never quotes a non-JSON error body', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('<html>private gateway page</html>', { status: 502 }),
      )
      const error = await rejectionOf(callSecretsManager(CONFIG, 'GetSecretValue', {}))
      expect(error).toMatchObject({ status: 502, code: undefined, body: undefined })
      expect((error as Error).message).toBe('AWS Secrets Manager API error 502: no error details')
    })

    it('scrubs request values from AWS messages and caps their length', async () => {
      mockFetch.mockResolvedValueOnce(
        Response.json(
          {
            __type: 'ValidationException',
            message: `Value 'hunter2-value' is invalid. ${'x'.repeat(900)}`,
          },
          { status: 400 },
        ),
      )
      const error = await rejectionOf(
        callSecretsManager(CONFIG, 'PutSecretValue', { SecretString: 'hunter2-value' }, [
          'hunter2-value',
        ]),
      )
      const message = (error as Error).message
      expect(message).not.toContain('hunter2-value')
      expect(message).toContain("Value '[redacted]' is invalid.")
      expect((error as AwsSecretsApiError).body?.message?.length).toBe(500)
    })

    it('reports a network failure without the underlying message', async () => {
      mockFetch.mockRejectedValueOnce(
        new TypeError('fetch failed: invalid header value Authorization AWS4 private', {
          cause: { code: 'ECONNREFUSED' },
        }),
      )
      const error = await rejectionOf(callSecretsManager(CONFIG, 'GetSecretValue', {}))
      expect((error as Error).message).toBe(
        'AWS Secrets Manager network request failed (ECONNREFUSED).',
      )
      expect(JSON.stringify((error as Error).cause)).not.toContain('private')
      expect((error as Error).cause).toEqual({ name: 'TypeError', code: 'ECONNREFUSED' })
    })

    it('reports a timeout as timed out', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('The operation timed out.', 'TimeoutError'))
      await expect(callSecretsManager(CONFIG, 'GetSecretValue', {})).rejects.toThrow(
        'AWS Secrets Manager network request failed (timed out).',
      )
    })

    it('reports a body that cannot be read without its contents', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.reject(new Error('private partial body')),
      } as unknown as Response)
      await expect(callSecretsManager(CONFIG, 'GetSecretValue', {})).rejects.toThrow(
        'AWS Secrets Manager response could not be read (network error).',
      )
    })
  })
})
