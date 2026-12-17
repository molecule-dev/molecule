import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import { AwsSecretsApiError } from '../errors.js'
import { createAwsSecretsProvider, provider as defaultProvider } from '../provider.js'

interface TrackedFailure {
  bond: string
  operation: string
  error?: { name?: string; message?: string }
  detail?: string
}

const mockFetch = vi.fn<typeof fetch>()
const { trackBondFailure } = vi.hoisted(() => ({
  trackBondFailure: vi.fn<(event: TrackedFailure) => void>(),
}))
vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure,
}))

const ENDPOINT = 'https://secretsmanager.us-east-1.amazonaws.com/'
const ACCESS_KEY_ID = 'AKIDEXAMPLE'
const SECRET_ACCESS_KEY = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const ENV_KEYS = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_REGION',
  'AWS_SECRETS_PREFIX',
  'AWS_SECRETS_BUNDLE_ID',
  'AWS_SECRETS_BASE_URL',
  'AWS_SECRETS_FALLBACK_TO_ENV',
  '__TEST_AWS_KEY__',
  '__TEST_AWS_OTHER__',
] as const

const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

/** Restores the environment variables this file touches. */
function restoreEnv(): void {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

/** An AWS JSON error reply. */
function awsError(code: string, message = 'Request failed', status = 400): Response {
  return Response.json({ __type: code, message }, { status })
}

/** AWS's reply for a secret that does not exist. */
function notFound(): Response {
  return awsError('ResourceNotFoundException', "Secrets Manager can't find the specified secret.")
}

/** The ARN AWS would assign to a secret name. */
function arnOf(name: string): string {
  return `arn:aws:secretsmanager:us-east-1:123456789012:secret:${name}-AbCdEf`
}

/** A `GetSecretValue` reply. */
function secretReply(secretString: string, name = 'KEY'): Response {
  return Response.json({
    ARN: arnOf(name),
    Name: name,
    SecretString: secretString,
    VersionId: 'v1',
    VersionStages: ['AWSCURRENT'],
  })
}

/** A `BatchGetSecretValue` reply. */
function batchReply(
  values: Record<string, string>,
  errors: Array<{ SecretId: string; ErrorCode: string; Message?: string }> = [],
  nextToken?: string,
): Response {
  return Response.json({
    SecretValues: Object.entries(values).map(([name, value]) => ({
      ARN: arnOf(name),
      Name: name,
      SecretString: value,
    })),
    Errors: errors,
    ...(nextToken ? { NextToken: nextToken } : {}),
  })
}

/** The fetch call at `index`, decoded. */
function fetchCall(index: number): {
  url: string
  target: string
  headers: Record<string, string>
  body: Record<string, unknown>
  init: RequestInit
} {
  const call = mockFetch.mock.calls[index]
  if (!call) throw new Error(`fetch call ${index} was not made`)
  const [input, init = {}] = call
  const headers = (init.headers ?? {}) as Record<string, string>
  return {
    url: String(input),
    target: (headers['X-Amz-Target'] ?? '').replace('secretsmanager.', ''),
    headers,
    body: JSON.parse(String(init.body)) as Record<string, unknown>,
    init,
  }
}

/** The operations called so far, in order. */
function targets(): string[] {
  return mockFetch.mock.calls.map((_call, index) => fetchCall(index).target)
}

/** The tracked `bond.failure` events, in order. */
function trackedEvents(): TrackedFailure[] {
  return trackBondFailure.mock.calls.map(([event]) => event)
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

/**
 * Serves one bundle secret from memory with a small delay per request, so
 * overlapping writes interleave as they would against AWS.
 */
function useBundleStore(initial: Record<string, string> | undefined): () => unknown {
  let stored = initial === undefined ? undefined : JSON.stringify(initial)
  mockFetch.mockImplementation(async (_input, init) => {
    const target = ((init?.headers ?? {}) as Record<string, string>)['X-Amz-Target']
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    await new Promise((resolve) => setTimeout(resolve, 2))
    if (target === 'secretsmanager.GetSecretValue') {
      return stored === undefined ? notFound() : secretReply(stored, 'myapp/bundle')
    }
    if (target === 'secretsmanager.PutSecretValue') {
      if (stored === undefined) return notFound()
      stored = String(body.SecretString)
      return Response.json({ VersionId: 'v2' })
    }
    if (target === 'secretsmanager.CreateSecret') {
      if (stored !== undefined) return awsError('ResourceExistsException', 'already exists')
      stored = String(body.SecretString)
      return Response.json({ Name: body.Name })
    }
    return awsError('UnknownOperationException', 'unexpected target')
  })
  return () => (stored === undefined ? undefined : JSON.parse(stored))
}

describe('@molecule/api-secrets-aws provider', () => {
  let errorSpy: MockInstance<typeof console.error>
  let warnSpy: MockInstance<typeof console.warn>

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    for (const key of ENV_KEYS) delete process.env[key]
    process.env.AWS_ACCESS_KEY_ID = ACCESS_KEY_ID
    process.env.AWS_SECRET_ACCESS_KEY = SECRET_ACCESS_KEY
    errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    vi.restoreAllMocks()
    restoreEnv()
  })

  describe('createAwsSecretsProvider', () => {
    it('creates a provider named "aws-secrets-manager" with every SecretsProvider method', () => {
      const provider = createAwsSecretsProvider()
      expect(provider.name).toBe('aws-secrets-manager')
      for (const method of [
        'get',
        'getMany',
        'set',
        'delete',
        'isAvailable',
        'syncToEnv',
      ] as const) {
        expect(typeof provider[method]).toBe('function')
      }
    })

    it('makes no request and reads no configuration at creation', () => {
      delete process.env.AWS_ACCESS_KEY_ID
      expect(() => createAwsSecretsProvider()).not.toThrow()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      [{ cacheTtl: -1 }, 'cacheTtl'],
      [{ cacheTtl: Number.NaN }, 'cacheTtl'],
      [{ recoveryWindowInDays: 6 }, 'recoveryWindowInDays'],
      [{ recoveryWindowInDays: 31 }, 'recoveryWindowInDays'],
      [{ recoveryWindowInDays: 7.5 }, 'recoveryWindowInDays'],
      [{ recoveryWindowInDays: 7, forceDeleteWithoutRecovery: true }, 'not both'],
    ])('rejects the invalid options %j', (options, message) => {
      expect(() => createAwsSecretsProvider(options)).toThrow(TypeError)
      expect(() => createAwsSecretsProvider(options)).toThrow(message)
    })
  })

  describe('get (one secret per key)', () => {
    it('reads the secret with a signed GetSecretValue call', async () => {
      mockFetch.mockResolvedValueOnce(secretReply('secret-value', 'API_KEY'))
      const provider = createAwsSecretsProvider()
      expect(await provider.get('API_KEY')).toBe('secret-value')

      expect(mockFetch).toHaveBeenCalledOnce()
      const call = fetchCall(0)
      expect(call.url).toBe(ENDPOINT)
      expect(call.init.method).toBe('POST')
      expect(call.init.redirect).toBe('error')
      expect(call.target).toBe('GetSecretValue')
      expect(call.body).toEqual({ SecretId: 'API_KEY' })
      expect(call.headers['Content-Type']).toBe('application/x-amz-json-1.1')
      expect(call.headers.Authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/secretsmanager\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-target, Signature=[0-9a-f]{64}$/,
      )
      expect(JSON.stringify(call.init)).not.toContain(SECRET_ACCESS_KEY)
    })

    it('signs the request exactly as the AWS SDK does (region, prefix and session token)', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2015-08-30T12:36:00Z'))
      process.env.AWS_REGION = 'eu-west-1'
      process.env.AWS_SESSION_TOKEN = 'IQoJb3JpZ2lu' + 'X2VjTOKEN'
      process.env.AWS_SECRETS_PREFIX = 'myapp/prod/'
      mockFetch.mockResolvedValueOnce(secretReply('v', 'myapp/prod/KEY'))

      expect(await createAwsSecretsProvider().get('KEY')).toBe('v')
      const call = fetchCall(0)
      expect(call.url).toBe('https://secretsmanager.eu-west-1.amazonaws.com/')
      expect(call.init.body).toBe('{"SecretId":"myapp/prod/KEY"}')
      expect(call.headers).toEqual({
        'Content-Type': 'application/x-amz-json-1.1',
        'X-Amz-Target': 'secretsmanager.GetSecretValue',
        'X-Amz-Date': '20150830T123600Z',
        'X-Amz-Security-Token': 'IQoJb3JpZ2lu' + 'X2VjTOKEN',
        Authorization:
          'AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/eu-west-1/secretsmanager/aws4_request, ' +
          'SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, ' +
          'Signature=36ce2d9d0e530ebc6809fa39ae44515e3eae075c94fecea7aa953cf3d90102a4',
      })
    })

    it('uses the China partition endpoint for cn- regions', async () => {
      mockFetch.mockResolvedValueOnce(secretReply('v'))
      await createAwsSecretsProvider({ region: 'cn-north-1' }).get('KEY')
      expect(fetchCall(0).url).toBe('https://secretsmanager.cn-north-1.amazonaws.com.cn/')
    })

    it('honors AWS_SECRETS_BASE_URL while still signing for AWS_REGION', async () => {
      process.env.AWS_SECRETS_BASE_URL = 'http://localhost:4566/'
      process.env.AWS_REGION = 'us-west-2'
      mockFetch.mockResolvedValueOnce(secretReply('local'))
      expect(await createAwsSecretsProvider().get('KEY')).toBe('local')
      expect(fetchCall(0).url).toBe('http://localhost:4566/')
      expect(fetchCall(0).headers.Authorization).toContain('/us-west-2/secretsmanager/aws4_request')
    })

    it('prefers the baseUrl and credential options over the environment', async () => {
      process.env.AWS_SECRETS_BASE_URL = 'http://ignored:4566'
      mockFetch.mockResolvedValueOnce(secretReply('v'))
      await createAwsSecretsProvider({
        baseUrl: 'https://vpce.example.com',
        accessKeyId: 'AKIAOPTION',
        secretAccessKey: 'option-secret',
      }).get('KEY')
      expect(fetchCall(0).url).toBe('https://vpce.example.com/')
      expect(fetchCall(0).headers.Authorization).toContain('Credential=AKIAOPTION/')
    })

    it('reads credentials lazily, so values loaded after creation are used', async () => {
      delete process.env.AWS_ACCESS_KEY_ID
      const provider = createAwsSecretsProvider()
      process.env.AWS_ACCESS_KEY_ID = 'AKIALATE'
      mockFetch.mockResolvedValueOnce(secretReply('v'))
      expect(await provider.get('KEY')).toBe('v')
      expect(fetchCall(0).headers.Authorization).toContain('Credential=AKIALATE/')
    })

    it.each([
      ['a missing secret', notFound()],
      [
        'a secret scheduled for deletion',
        awsError(
          'InvalidRequestException',
          "You can't perform this operation on the secret because it was marked for deletion.",
        ),
      ],
    ])(
      'returns undefined for %s without falling back or reporting a failure',
      async (_label, reply) => {
        process.env.__TEST_AWS_KEY__ = 'env-value'
        mockFetch.mockResolvedValueOnce(reply)
        expect(await createAwsSecretsProvider().get('__TEST_AWS_KEY__')).toBeUndefined()
        expect(trackBondFailure).not.toHaveBeenCalled()
        expect(errorSpy).not.toHaveBeenCalled()
      },
    )

    it('returns undefined for an empty key without a request', async () => {
      expect(await createAwsSecretsProvider().get('  ')).toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('caches values and "not found" for the TTL, then reads again', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      const provider = createAwsSecretsProvider({ cacheTtl: 1000 })
      mockFetch.mockResolvedValueOnce(secretReply('old')).mockResolvedValueOnce(notFound())
      expect(await provider.get('KEY')).toBe('old')
      expect(await provider.get('MISSING')).toBeUndefined()
      expect(await provider.get('KEY')).toBe('old')
      expect(await provider.get('MISSING')).toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(2)

      vi.setSystemTime(Date.now() + 1001)
      mockFetch.mockResolvedValueOnce(secretReply('new'))
      expect(await provider.get('KEY')).toBe('new')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('does not cache with cacheTtl 0', async () => {
      mockFetch.mockResolvedValueOnce(secretReply('a')).mockResolvedValueOnce(secretReply('b'))
      const provider = createAwsSecretsProvider({ cacheTtl: 0 })
      expect(await provider.get('KEY')).toBe('a')
      expect(await provider.get('KEY')).toBe('b')
    })

    it('never serves a value cached under other credentials', async () => {
      const provider = createAwsSecretsProvider()
      mockFetch.mockResolvedValueOnce(secretReply('first-identity'))
      expect(await provider.get('KEY')).toBe('first-identity')
      process.env.AWS_SECRET_ACCESS_KEY = 'rotated-secret'
      mockFetch.mockResolvedValueOnce(secretReply('second-identity'))
      expect(await provider.get('KEY')).toBe('second-identity')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    it('treats a SecretBinary secret as a read failure', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ Name: 'BIN', SecretBinary: 'AAEC' }))
      const provider = createAwsSecretsProvider({ fallbackToEnv: false })
      await expect(provider.get('BIN')).rejects.toThrow(
        'AWS secret "BIN" stores SecretBinary; this provider reads only SecretString values.',
      )
      expect(trackedEvents()[0]?.operation).toBe('get')
    })

    it('treats a reply without SecretString as invalid', async () => {
      mockFetch.mockResolvedValueOnce(new Response('<html>'))
      await expect(createAwsSecretsProvider({ fallbackToEnv: false }).get('KEY')).rejects.toThrow(
        'AWS Secrets Manager returned an invalid GetSecretValue response.',
      )
    })
  })

  describe('missing configuration', () => {
    it('falls back to process.env without a request when AWS_ACCESS_KEY_ID is missing', async () => {
      delete process.env.AWS_ACCESS_KEY_ID
      process.env.__TEST_AWS_KEY__ = 'env-value'
      expect(await createAwsSecretsProvider().get('__TEST_AWS_KEY__')).toBe('env-value')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackedEvents()).toHaveLength(1)
      expect(trackedEvents()[0]?.operation).toBe('get')
      expect(errorSpy).toHaveBeenCalled()
    })

    it('throws configNotConfiguredError when the fallback is disabled', async () => {
      delete process.env.AWS_SECRET_ACCESS_KEY
      const error = await rejectionOf(createAwsSecretsProvider({ fallbackToEnv: false }).get('KEY'))
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('AWS_SECRET_ACCESS_KEY is not set')
      expect((error as Error).message).toContain('https://console.aws.amazon.com/iam/')
    })

    it.each(['set', 'delete'] as const)(
      'makes %s throw configNotConfiguredError',
      async (method) => {
        delete process.env.AWS_ACCESS_KEY_ID
        const provider = createAwsSecretsProvider()
        const error = await rejectionOf(
          method === 'set' ? provider.set!('KEY', 'value') : provider.delete!('KEY'),
        )
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackedEvents().map((event) => event.operation)).toEqual([method])
      },
    )
  })

  describe('vendor and network failures', () => {
    it.each([
      [500, 'InternalServiceError'],
      [400, 'ThrottlingException'],
    ])('throws AwsSecretsApiError for HTTP %s %s and reports it', async (status, code) => {
      mockFetch.mockResolvedValueOnce(awsError(code, 'Something failed', status))
      const error = await rejectionOf(createAwsSecretsProvider({ fallbackToEnv: false }).get('KEY'))
      expect(error).toBeInstanceOf(AwsSecretsApiError)
      expect(error).toMatchObject({ status, code })
      expect(error).not.toHaveProperty('statusCode')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'secrets-aws',
        operation: 'get',
        error: {
          name: `AwsSecretsHttp${status}`,
          message: `AWS Secrets Manager API error ${status} (${code}): Something failed`,
        },
        detail: code,
      })
    })

    it('reports a network failure without the underlying message', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError(`fetch failed ${SECRET_ACCESS_KEY}`))
      await expect(createAwsSecretsProvider({ fallbackToEnv: false }).get('KEY')).rejects.toThrow(
        'AWS Secrets Manager network request failed (network error).',
      )
      const event = trackedEvents()[0]
      expect(event?.operation).toBe('get')
      expect(JSON.stringify(event)).not.toContain(SECRET_ACCESS_KEY)
    })

    it('reports every failed operation once, including fallbacks and probes, without raw replies', async () => {
      mockFetch.mockImplementation(() =>
        Promise.resolve(new Response('private-reply', { status: 503 })),
      )
      const provider = createAwsSecretsProvider()
      await expect(provider.get('constructor')).resolves.toBeUndefined()
      const values = await provider.getMany(['__proto__'])
      expect(Object.hasOwn(values, '__proto__')).toBe(true)
      expect(values['__proto__']).toBeUndefined()
      await provider.syncToEnv!(['MISSING'])
      await expect(provider.isAvailable()).resolves.toBe(false)
      await expect(provider.set!('KEY', 'private-value')).rejects.toThrow('503')
      await expect(provider.delete!('KEY')).rejects.toThrow('503')
      expect(trackedEvents().map((event) => event.operation)).toEqual([
        'get',
        'getMany',
        'syncToEnv',
        'isAvailable',
        'set',
        'delete',
      ])
      for (const event of trackedEvents()) {
        expect(event.bond).toBe('secrets-aws')
        expect(event.error?.name).toBe('AwsSecretsHttp503')
        expect(JSON.stringify(event)).not.toContain('private')
      }
      for (const [, init] of mockFetch.mock.calls) expect(init?.redirect).toBe('error')
    })
  })

  describe('access denials', () => {
    it.each([
      ['UnrecognizedClientException', 400],
      ['InvalidSignatureException', 400],
      ['ExpiredTokenException', 400],
      ['', 401],
    ])(
      'after %s (HTTP %s) clears the cache and refuses the env fallback until AWS accepts a request',
      async (code, status) => {
        process.env.__TEST_AWS_KEY__ = 'old-environment'
        const provider = createAwsSecretsProvider({ fallbackToEnv: true })
        mockFetch.mockResolvedValueOnce(secretReply('cached'))
        expect(await provider.get('__TEST_AWS_KEY__')).toBe('cached')

        mockFetch.mockResolvedValueOnce(
          code
            ? awsError(code, 'The security token is invalid.', status)
            : new Response(null, { status }),
        )
        expect(await provider.isAvailable()).toBe(false)

        mockFetch.mockRejectedValueOnce(new Error('offline'))
        await expect(provider.get('__TEST_AWS_KEY__')).rejects.toThrow(code || String(status))

        mockFetch.mockResolvedValueOnce(secretReply('fresh'))
        expect(await provider.getMany(['__TEST_AWS_KEY__'])).toEqual({ __TEST_AWS_KEY__: 'fresh' })
      },
    )

    it('never serves a reply that began before a rejection, even after recovery', async () => {
      const provider = createAwsSecretsProvider()
      let finishBody!: (text: string) => void
      let readingBody!: () => void
      const bodyStarted = new Promise<void>((resolve) => {
        readingBody = resolve
      })
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => {
          readingBody()
          return new Promise<string>((resolve) => {
            finishBody = resolve
          })
        },
      } as unknown as Response)
      const pending = provider.get('KEY')
      await bodyStarted

      mockFetch.mockResolvedValueOnce(awsError('UnrecognizedClientException', 'invalid token'))
      await expect(provider.getMany(['KEY', 'OTHER'])).rejects.toThrow(
        'UnrecognizedClientException',
      )
      mockFetch.mockResolvedValueOnce(secretReply('new'))
      expect(await provider.get('KEY')).toBe('new')

      finishBody(JSON.stringify({ Name: 'KEY', SecretString: 'stale' }))
      await expect(pending).rejects.toThrow('UnrecognizedClientException')
      expect(await provider.get('KEY')).toBe('new')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('fails a read the IAM policy denies without the env fallback, and keeps it for other failures', async () => {
      process.env.__TEST_AWS_KEY__ = 'env-value'
      const provider = createAwsSecretsProvider()
      mockFetch.mockResolvedValueOnce(
        awsError(
          'AccessDeniedException',
          'User: arn:aws:iam::123456789012:user/app is not authorized to perform: secretsmanager:GetSecretValue',
        ),
      )
      await expect(provider.get('__TEST_AWS_KEY__')).rejects.toThrow('AccessDeniedException')
      mockFetch.mockResolvedValueOnce(awsError('InternalServiceError', 'boom', 500))
      expect(await provider.get('__TEST_AWS_KEY__')).toBe('env-value')
    })

    it('treats "not found" as proof the credentials work again', async () => {
      process.env.__TEST_AWS_KEY__ = 'env-value'
      const provider = createAwsSecretsProvider()
      mockFetch.mockResolvedValueOnce(awsError('UnrecognizedClientException', 'invalid'))
      await expect(provider.get('A')).rejects.toThrow('UnrecognizedClientException')
      mockFetch.mockResolvedValueOnce(notFound())
      expect(await provider.get('B')).toBeUndefined()
      mockFetch.mockResolvedValueOnce(awsError('InternalServiceError', 'boom', 500))
      expect(await provider.get('__TEST_AWS_KEY__')).toBe('env-value')
    })
  })

  describe('getMany (one secret per key)', () => {
    it('reads several secrets with one BatchGetSecretValue call, matching by name or ARN', async () => {
      const arnB = arnOf('B')
      mockFetch.mockResolvedValueOnce(
        batchReply({ A: 'value-a', B: 'value-b' }, [
          { SecretId: 'MISSING', ErrorCode: 'ResourceNotFoundException', Message: 'not found' },
        ]),
      )
      const result = await createAwsSecretsProvider().getMany(['A', arnB, 'MISSING'])
      expect(result).toEqual({ A: 'value-a', [arnB]: 'value-b', MISSING: undefined })
      expect(mockFetch).toHaveBeenCalledOnce()
      expect(fetchCall(0).target).toBe('BatchGetSecretValue')
      expect(fetchCall(0).body).toEqual({ SecretIdList: ['A', arnB, 'MISSING'] })
    })

    it('applies the prefix to every secret ID and maps results back to keys', async () => {
      process.env.AWS_SECRETS_PREFIX = 'app/'
      mockFetch.mockResolvedValueOnce(batchReply({ 'app/A': 'a', 'app/B': 'b' }))
      expect(await createAwsSecretsProvider().getMany(['A', 'B'])).toEqual({ A: 'a', B: 'b' })
      expect(fetchCall(0).body).toEqual({ SecretIdList: ['app/A', 'app/B'] })
    })

    it('splits more than 20 keys into batches of 20', async () => {
      mockFetch.mockImplementation(async (_input, init) => {
        const ids = (JSON.parse(String(init?.body)) as { SecretIdList: string[] }).SecretIdList
        return batchReply(Object.fromEntries(ids.map((id) => [id, `value-${id}`])))
      })
      const keys = Array.from({ length: 25 }, (_value, index) => `KEY_${index}`)
      const result = await createAwsSecretsProvider().getMany(keys)
      expect(Object.keys(result)).toHaveLength(25)
      expect(result.KEY_24).toBe('value-KEY_24')
      expect(
        mockFetch.mock.calls.map((_call, index) => fetchCall(index).body.SecretIdList),
      ).toEqual([keys.slice(0, 20), keys.slice(20)])
    })

    it('follows NextToken until every key is settled', async () => {
      mockFetch
        .mockResolvedValueOnce(batchReply({ A: 'a' }, [], 'page-2'))
        .mockResolvedValueOnce(batchReply({ B: 'b' }))
      expect(await createAwsSecretsProvider().getMany(['A', 'B'])).toEqual({ A: 'a', B: 'b' })
      expect(fetchCall(1).body).toEqual({ SecretIdList: ['A', 'B'], NextToken: 'page-2' })
    })

    it('treats a batch entry scheduled for deletion as missing', async () => {
      mockFetch.mockResolvedValueOnce(
        batchReply({ A: 'a' }, [
          {
            SecretId: 'GONE',
            ErrorCode: 'InvalidRequestException',
            Message:
              "You can't perform this operation on the secret because it was marked for deletion.",
          },
        ]),
      )
      expect(await createAwsSecretsProvider().getMany(['A', 'GONE'])).toEqual({
        A: 'a',
        GONE: undefined,
      })
      expect(mockFetch).toHaveBeenCalledOnce()
    })

    it('re-reads a key with any other per-secret error on its own, so the real error surfaces', async () => {
      process.env.__TEST_AWS_KEY__ = 'env-a'
      process.env.__TEST_AWS_OTHER__ = 'env-b'
      mockFetch
        .mockResolvedValueOnce(
          batchReply({ __TEST_AWS_KEY__: 'a' }, [
            { SecretId: '__TEST_AWS_OTHER__', ErrorCode: 'DecryptionFailure', Message: 'KMS' },
          ]),
        )
        .mockResolvedValueOnce(awsError('DecryptionFailure', 'Secrets Manager cannot decrypt.'))
      const result = await createAwsSecretsProvider().getMany([
        '__TEST_AWS_KEY__',
        '__TEST_AWS_OTHER__',
      ])
      expect(targets()).toEqual(['BatchGetSecretValue', 'GetSecretValue'])
      expect(fetchCall(1).body).toEqual({ SecretId: '__TEST_AWS_OTHER__' })
      expect(result).toEqual({ __TEST_AWS_KEY__: 'env-a', __TEST_AWS_OTHER__: 'env-b' })
      expect(trackedEvents()).toEqual([
        expect.objectContaining({ operation: 'getMany', detail: 'DecryptionFailure' }),
      ])
    })

    it.each(['AccessDeniedException', 'UnknownOperationException'])(
      'switches to one GetSecretValue per key after the batch fails with %s',
      async (code) => {
        const provider = createAwsSecretsProvider({ cacheTtl: 0 })
        mockFetch
          .mockResolvedValueOnce(awsError(code, 'batch refused'))
          .mockResolvedValueOnce(secretReply('a', 'A'))
          .mockResolvedValueOnce(notFound())
        expect(await provider.getMany(['A', 'B'])).toEqual({ A: 'a', B: undefined })
        expect(targets()).toEqual(['BatchGetSecretValue', 'GetSecretValue', 'GetSecretValue'])

        mockFetch
          .mockResolvedValueOnce(secretReply('a2', 'A'))
          .mockResolvedValueOnce(secretReply('b2', 'B'))
        expect(await provider.getMany(['A', 'B'])).toEqual({ A: 'a2', B: 'b2' })
        expect(targets().slice(3)).toEqual(['GetSecretValue', 'GetSecretValue'])
        expect(trackBondFailure).not.toHaveBeenCalled()
      },
    )

    it('requests only uncached keys, once each', async () => {
      const provider = createAwsSecretsProvider()
      mockFetch.mockResolvedValueOnce(secretReply('a', 'A'))
      await provider.get('A')
      mockFetch.mockResolvedValueOnce(secretReply('b', 'B'))
      expect(await provider.getMany(['A', 'B', 'B'])).toEqual({ A: 'a', B: 'b' })
      expect(targets()).toEqual(['GetSecretValue', 'GetSecretValue'])
      expect(fetchCall(1).body).toEqual({ SecretId: 'B' })
    })

    it('treats prototype names as ordinary keys', async () => {
      mockFetch.mockResolvedValueOnce(
        batchReply({ ['__proto__']: 'stored' }, [
          { SecretId: 'constructor', ErrorCode: 'ResourceNotFoundException' },
        ]),
      )
      const values = await createAwsSecretsProvider().getMany(['__proto__', 'constructor'])
      expect(Object.hasOwn(values, '__proto__')).toBe(true)
      expect(values['__proto__']).toBe('stored')
      expect(values.constructor).toBeUndefined()
    })

    it('rejects a malformed batch reply', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ SecretValues: 'nope' }))
      await expect(
        createAwsSecretsProvider({ fallbackToEnv: false }).getMany(['A', 'B']),
      ).rejects.toThrow('AWS Secrets Manager returned an invalid BatchGetSecretValue response.')
    })
  })

  describe('bundle mode', () => {
    beforeEach(() => {
      process.env.AWS_SECRETS_BUNDLE_ID = 'myapp/bundle'
      process.env.AWS_SECRETS_PREFIX = 'ignored/'
    })

    it('reads every key from one JSON secret, stringifying numbers and booleans', async () => {
      mockFetch.mockResolvedValueOnce(
        secretReply(
          JSON.stringify({ DATABASE_URL: 'postgres://db', PORT: 5432, DEBUG: false }),
          'myapp/bundle',
        ),
      )
      const provider = createAwsSecretsProvider()
      expect(await provider.get('DATABASE_URL')).toBe('postgres://db')
      expect(await provider.getMany(['PORT', 'DEBUG', 'MISSING'])).toEqual({
        PORT: '5432',
        DEBUG: 'false',
        MISSING: undefined,
      })
      expect(mockFetch).toHaveBeenCalledOnce()
      expect(fetchCall(0).target).toBe('GetSecretValue')
      expect(fetchCall(0).body).toEqual({ SecretId: 'myapp/bundle' })
    })

    it('prefers the bundleSecretId option', async () => {
      mockFetch.mockResolvedValueOnce(secretReply('{"A":"a"}', 'other'))
      expect(await createAwsSecretsProvider({ bundleSecretId: 'other' }).get('A')).toBe('a')
      expect(fetchCall(0).body).toEqual({ SecretId: 'other' })
    })

    it('reads a missing bundle as empty', async () => {
      process.env.__TEST_AWS_KEY__ = 'env-value'
      mockFetch.mockResolvedValueOnce(notFound())
      expect(await createAwsSecretsProvider().get('__TEST_AWS_KEY__')).toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each([
      ['not JSON', 'sk_live_PRIVATE not json'],
      ['a nested value', JSON.stringify({ A: { nested: 'sk_live_PRIVATE' } })],
      ['an array', JSON.stringify(['sk_live_PRIVATE'])],
      ['null', JSON.stringify({ A: null, B: 'sk_live_PRIVATE' })],
    ])('rejects a bundle holding %s without quoting it anywhere', async (_label, secretString) => {
      mockFetch.mockResolvedValueOnce(secretReply(secretString, 'myapp/bundle'))
      const error = await rejectionOf(createAwsSecretsProvider({ fallbackToEnv: false }).get('A'))
      expect((error as Error).message).toBe(
        `AWS bundle secret "myapp/bundle" must hold a JSON object of string values (the console's key/value secret type).`,
      )
      expect((error as Error).cause).toBeUndefined()
      expect(JSON.stringify(trackedEvents())).not.toContain('PRIVATE')
      for (const args of errorSpy.mock.calls) {
        expect(
          args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(' '),
        ).not.toContain('PRIVATE')
      }
    })

    it('serves prototype names as own data', async () => {
      mockFetch.mockResolvedValueOnce(secretReply('{"__proto__":"stored"}', 'myapp/bundle'))
      const values = await createAwsSecretsProvider().getMany(['__proto__', 'toString'])
      expect(values['__proto__']).toBe('stored')
      expect(values.toString).toBeUndefined()
    })

    it('set merges into a fresh read of the bundle with PutSecretValue', async () => {
      const read = useBundleStore({ KEEP: 'kept', NEW_KEY: 'old' })
      const provider = createAwsSecretsProvider()
      expect(await provider.get('NEW_KEY')).toBe('old')
      await provider.set!('NEW_KEY', 'new-value')
      expect(targets()).toEqual(['GetSecretValue', 'GetSecretValue', 'PutSecretValue'])
      const put = fetchCall(2).body
      expect(put.SecretId).toBe('myapp/bundle')
      expect(put.ClientRequestToken).toMatch(UUID)
      expect(read()).toEqual({ KEEP: 'kept', NEW_KEY: 'new-value' })
      expect(await provider.get('NEW_KEY')).toBe('new-value')
    })

    it('set creates the bundle when it does not exist', async () => {
      const read = useBundleStore(undefined)
      await createAwsSecretsProvider().set!('FIRST', 'value')
      expect(targets()).toEqual(['GetSecretValue', 'CreateSecret'])
      expect(fetchCall(1).body).toMatchObject({
        Name: 'myapp/bundle',
        SecretString: '{"FIRST":"value"}',
      })
      expect(fetchCall(1).body.ClientRequestToken).toMatch(UUID)
      expect(read()).toEqual({ FIRST: 'value' })
    })

    it('merges into a bundle another writer created first', async () => {
      mockFetch
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(awsError('ResourceExistsException', 'exists'))
        .mockResolvedValueOnce(secretReply('{"THEIRS":"t"}', 'myapp/bundle'))
        .mockResolvedValueOnce(Response.json({ VersionId: 'v2' }))
      await createAwsSecretsProvider().set!('MINE', 'm')
      expect(targets()).toEqual([
        'GetSecretValue',
        'CreateSecret',
        'GetSecretValue',
        'PutSecretValue',
      ])
      expect(JSON.parse(String(fetchCall(3).body.SecretString))).toEqual({ THEIRS: 't', MINE: 'm' })
    })

    it('serializes overlapping writes so none is lost', async () => {
      const read = useBundleStore({ SEED: 's' })
      const provider = createAwsSecretsProvider()
      await Promise.all([
        provider.set!('A', '1'),
        provider.set!('B', '2'),
        provider.delete!('SEED'),
      ])
      expect(read()).toEqual({ A: '1', B: '2' })
    })

    it('delete rewrites the bundle without the key, and skips the write when it is absent', async () => {
      const read = useBundleStore({ A: '1', B: '2' })
      const provider = createAwsSecretsProvider()
      await provider.delete!('A')
      expect(read()).toEqual({ B: '2' })
      expect(targets()).toEqual(['GetSecretValue', 'PutSecretValue'])
      await provider.delete!('A')
      expect(targets()).toEqual(['GetSecretValue', 'PutSecretValue', 'GetSecretValue'])
    })

    it('scrubs every bundle value from a write error', async () => {
      mockFetch
        .mockResolvedValueOnce(secretReply('{"OTHER":"other-private-value"}', 'myapp/bundle'))
        .mockResolvedValueOnce(
          awsError(
            'ValidationException',
            'Bad SecretString {"OTHER":"other-private-value","K":"v-private"}',
          ),
        )
      const error = await rejectionOf(createAwsSecretsProvider().set!('K', 'v-private'))
      expect((error as Error).message).toBe(
        'AWS Secrets Manager API error 400 (ValidationException): Bad SecretString [redacted]',
      )
      expect(JSON.stringify(trackedEvents())).not.toContain('private')
    })

    it('isAvailable is true when the bundle exists and false when it does not', async () => {
      mockFetch.mockResolvedValueOnce(secretReply('{}', 'myapp/bundle'))
      expect(await createAwsSecretsProvider().isAvailable()).toBe(true)
      mockFetch.mockResolvedValueOnce(notFound())
      expect(await createAwsSecretsProvider().isAvailable()).toBe(false)
      expect(trackedEvents().map((event) => event.operation)).toEqual(['isAvailable'])
    })
  })

  describe('set (one secret per key)', () => {
    it('stores a new version with PutSecretValue', async () => {
      process.env.AWS_SECRETS_PREFIX = 'myapp/'
      mockFetch.mockResolvedValueOnce(Response.json({ VersionId: 'v2' }))
      await createAwsSecretsProvider().set!('KEY', 'new-value')
      expect(fetchCall(0).target).toBe('PutSecretValue')
      expect(fetchCall(0).body).toEqual({
        SecretId: 'myapp/KEY',
        SecretString: 'new-value',
        ClientRequestToken: expect.stringMatching(UUID),
      })
    })

    it('creates the secret when it does not exist', async () => {
      mockFetch
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(Response.json({ Name: 'KEY' }))
      await createAwsSecretsProvider().set!('KEY', 'value')
      expect(targets()).toEqual(['PutSecretValue', 'CreateSecret'])
      expect(fetchCall(1).body).toEqual({
        Name: 'KEY',
        SecretString: 'value',
        ClientRequestToken: expect.stringMatching(UUID),
      })
      expect(fetchCall(1).body.ClientRequestToken).not.toBe(fetchCall(0).body.ClientRequestToken)
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('stores a new version when another writer created the secret first', async () => {
      mockFetch
        .mockResolvedValueOnce(notFound())
        .mockResolvedValueOnce(awsError('ResourceExistsException', 'exists'))
        .mockResolvedValueOnce(Response.json({ VersionId: 'v1' }))
      await createAwsSecretsProvider().set!('KEY', 'value')
      expect(targets()).toEqual(['PutSecretValue', 'CreateSecret', 'PutSecretValue'])
    })

    it('throws for a secret scheduled for deletion instead of creating it', async () => {
      mockFetch.mockResolvedValueOnce(
        awsError(
          'InvalidRequestException',
          "You can't perform this operation on the secret because it was marked for deletion.",
        ),
      )
      const error = await rejectionOf(createAwsSecretsProvider().set!('KEY', 'value'))
      expect(error).toMatchObject({ code: 'InvalidRequestException' })
      expect(mockFetch).toHaveBeenCalledOnce()
      expect(trackedEvents().map((event) => event.operation)).toEqual(['set'])
    })

    it('never quotes the value in errors or telemetry', async () => {
      mockFetch.mockResolvedValueOnce(
        awsError('ValidationException', "Value 'sk_live_" + "value_123' at 'secretString' failed"),
      )
      const error = await rejectionOf(
        createAwsSecretsProvider().set!('KEY', 'sk_live_' + 'value_123'),
      )
      expect((error as Error).message).toContain("Value '[redacted]' at 'secretString' failed")
      expect(JSON.stringify(trackedEvents())).not.toContain('sk_live_' + 'value_123')
    })

    it('rejects an empty key without a request', async () => {
      await expect(createAwsSecretsProvider().set!(' ', 'value')).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('invalidates cached reads', async () => {
      const provider = createAwsSecretsProvider()
      mockFetch.mockResolvedValueOnce(secretReply('old'))
      await provider.get('KEY')
      mockFetch.mockResolvedValueOnce(Response.json({ VersionId: 'v2' }))
      await provider.set!('KEY', 'new')
      mockFetch.mockResolvedValueOnce(secretReply('new'))
      expect(await provider.get('KEY')).toBe('new')
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('does not refill the cache from a read that began before the write', async () => {
      const provider = createAwsSecretsProvider()
      let finishRead!: (value: Response) => void
      mockFetch.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          finishRead = resolve
        }),
      )
      const pending = provider.get('KEY')
      mockFetch.mockResolvedValueOnce(Response.json({ VersionId: 'v2' }))
      await provider.set!('KEY', 'new')
      finishRead(secretReply('old'))
      expect(await pending).toBe('old')
      mockFetch.mockResolvedValueOnce(secretReply('new'))
      expect(await provider.get('KEY')).toBe('new')
    })
  })

  describe('delete (one secret per key)', () => {
    it("schedules deletion with AWS's default recovery window", async () => {
      process.env.AWS_SECRETS_PREFIX = 'myapp/'
      mockFetch.mockResolvedValueOnce(Response.json({ Name: 'myapp/KEY' }))
      await createAwsSecretsProvider().delete!('KEY')
      expect(fetchCall(0).target).toBe('DeleteSecret')
      expect(fetchCall(0).body).toEqual({ SecretId: 'myapp/KEY' })
    })

    it.each([
      [{ forceDeleteWithoutRecovery: true }, { ForceDeleteWithoutRecovery: true }],
      [{ recoveryWindowInDays: 7 }, { RecoveryWindowInDays: 7 }],
    ])('passes %j to DeleteSecret', async (options, fields) => {
      mockFetch.mockResolvedValueOnce(Response.json({}))
      await createAwsSecretsProvider(options).delete!('KEY')
      expect(fetchCall(0).body).toEqual({ SecretId: 'KEY', ...fields })
    })

    it.each([
      ['missing', notFound()],
      [
        'already scheduled for deletion',
        awsError('InvalidRequestException', 'The secret is already scheduled for deletion.'),
      ],
    ])('treats a %s secret as deleted', async (_label, reply) => {
      mockFetch.mockResolvedValueOnce(reply)
      await expect(createAwsSecretsProvider().delete!('KEY')).resolves.toBeUndefined()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('invalidates cached reads', async () => {
      const provider = createAwsSecretsProvider()
      mockFetch.mockResolvedValueOnce(secretReply('value'))
      await provider.get('KEY')
      mockFetch.mockResolvedValueOnce(Response.json({}))
      await provider.delete!('KEY')
      mockFetch.mockResolvedValueOnce(notFound())
      expect(await provider.get('KEY')).toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })
  })

  describe('isAvailable (one secret per key)', () => {
    it('probes with ListSecrets', async () => {
      mockFetch.mockResolvedValueOnce(Response.json({ SecretList: [] }))
      expect(await createAwsSecretsProvider().isAvailable()).toBe(true)
      expect(fetchCall(0).target).toBe('ListSecrets')
      expect(fetchCall(0).body).toEqual({ MaxResults: 1 })
    })

    it('filters the probe by the prefix', async () => {
      process.env.AWS_SECRETS_PREFIX = 'myapp/prod/'
      mockFetch.mockResolvedValueOnce(Response.json({ SecretList: [{ Name: 'myapp/prod/A' }] }))
      expect(await createAwsSecretsProvider().isAvailable()).toBe(true)
      expect(fetchCall(0).body).toEqual({
        MaxResults: 1,
        Filters: [{ Key: 'name', Values: ['myapp/prod/'] }],
      })
    })

    it('is false without credentials, without a request', async () => {
      delete process.env.AWS_SECRET_ACCESS_KEY
      expect(await createAwsSecretsProvider().isAvailable()).toBe(false)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['a network failure', () => Promise.reject(new Error('offline'))],
      ['an access denial', () => Promise.resolve(awsError('AccessDeniedException', 'no'))],
      ['a malformed reply', () => Promise.resolve(Response.json({ nope: true }))],
    ])('is false on %s', async (_label, reply) => {
      mockFetch.mockImplementationOnce(reply)
      expect(await createAwsSecretsProvider().isAvailable()).toBe(false)
      expect(trackedEvents().map((event) => event.operation)).toEqual(['isAvailable'])
    })
  })

  describe('syncToEnv', () => {
    it('copies found secrets into process.env and skips missing ones', async () => {
      mockFetch.mockResolvedValueOnce(
        batchReply({ __TEST_AWS_KEY__: 'synced' }, [
          { SecretId: '__TEST_AWS_OTHER__', ErrorCode: 'ResourceNotFoundException' },
        ]),
      )
      await createAwsSecretsProvider().syncToEnv!(['__TEST_AWS_KEY__', '__TEST_AWS_OTHER__'])
      expect(process.env.__TEST_AWS_KEY__).toBe('synced')
      expect(process.env.__TEST_AWS_OTHER__).toBeUndefined()
    })

    it('warns but does not throw when the read fails', async () => {
      mockFetch.mockRejectedValueOnce(new Error('offline'))
      await expect(
        createAwsSecretsProvider().syncToEnv!(['__TEST_AWS_KEY__']),
      ).resolves.toBeUndefined()
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to sync secrets from AWS Secrets Manager:',
        expect.any(Error),
      )
      expect(process.env.__TEST_AWS_KEY__).toBeUndefined()
    })
  })

  describe('fallbackToEnv policy', () => {
    it('logs the error at error severity when falling back (default)', async () => {
      process.env.__TEST_AWS_KEY__ = 'fallback-value'
      mockFetch.mockRejectedValueOnce(new Error('offline'))
      expect(await createAwsSecretsProvider().get('__TEST_AWS_KEY__')).toBe('fallback-value')
      expect(errorSpy).toHaveBeenCalled()
      const logged = errorSpy.mock.calls[0] ?? []
      expect(logged.some((arg) => typeof arg === 'object' && arg !== null && 'error' in arg)).toBe(
        true,
      )
    })

    it('re-throws without reading process.env when fallbackToEnv is false', async () => {
      process.env.__TEST_AWS_KEY__ = 'should-not-be-returned'
      mockFetch.mockRejectedValueOnce(new Error('offline'))
      await expect(
        createAwsSecretsProvider({ fallbackToEnv: false }).getMany(['__TEST_AWS_KEY__']),
      ).rejects.toThrow('AWS Secrets Manager network request failed')
      expect(errorSpy).toHaveBeenCalled()
    })

    it('reads AWS_SECRETS_FALLBACK_TO_ENV=false on each call', async () => {
      process.env.__TEST_AWS_KEY__ = 'env-value'
      const provider = createAwsSecretsProvider()
      process.env.AWS_SECRETS_FALLBACK_TO_ENV = ' off '
      mockFetch.mockRejectedValueOnce(new Error('offline'))
      await expect(provider.get('__TEST_AWS_KEY__')).rejects.toThrow('network request failed')
    })

    it('lets the explicit option override AWS_SECRETS_FALLBACK_TO_ENV', async () => {
      process.env.AWS_SECRETS_FALLBACK_TO_ENV = 'false'
      process.env.__TEST_AWS_KEY__ = 'env-wins'
      mockFetch.mockRejectedValueOnce(new Error('offline'))
      expect(await createAwsSecretsProvider({ fallbackToEnv: true }).get('__TEST_AWS_KEY__')).toBe(
        'env-wins',
      )
    })
  })

  describe('exports', () => {
    it('exports a default provider instance', () => {
      expect(defaultProvider.name).toBe('aws-secrets-manager')
      expect(typeof defaultProvider.get).toBe('function')
      expect(typeof defaultProvider.syncToEnv).toBe('function')
    })

    it('exports the provider API from the barrel without core or internal helpers', async () => {
      const index = (await import('../index.js')) as Record<string, unknown>
      expect(index.createAwsSecretsProvider).toBe(createAwsSecretsProvider)
      expect(index.provider).toBe(defaultProvider)
      expect(index.AwsSecretsApiError).toBe(AwsSecretsApiError)
      expect(index.AWS_SECRETS_DEFAULT_BASE_URL).toBe(
        'https://secretsmanager.us-east-1.amazonaws.com',
      )
      expect(index.AWS_SECRETS_DEFAULT_REGION).toBe('us-east-1')
      expect(Array.isArray(index.secretsAwsSecretDefinitions)).toBe(true)
      expect(index.setProvider).toBeUndefined()
      expect(index.signAwsRequest).toBeUndefined()
      expect(index.callSecretsManager).toBeUndefined()
    })

    it('registers its secret definitions at import time', async () => {
      await import('../index.js')
      for (const key of [
        'AWS_ACCESS_KEY_ID',
        'AWS_SECRET_ACCESS_KEY',
        'AWS_REGION',
        'AWS_SESSION_TOKEN',
        'AWS_SECRETS_PREFIX',
        'AWS_SECRETS_BUNDLE_ID',
        'AWS_SECRETS_BASE_URL',
      ]) {
        expect(getSecretDefinition(key)).toBeDefined()
      }
      expect(getSecretDefinition('AWS_ACCESS_KEY_ID')?.required).toBe(true)
      expect(getSecretDefinition('AWS_SESSION_TOKEN')?.required).toBe(false)
      expect(getSecretDefinition('AWS_REGION')?.default).toBe('us-east-1')
    })
  })
})
