/**
 * Tests for the Google Meet bond's credentials: missing-secret errors, lazy environment
 * reads, caller-supplied tokens, the OAuth refresh-token grant, the RS256 service-account
 * JWT grant, token caching with expiry skew, and token-endpoint failures.
 *
 * @module
 */

import { createVerify, generateKeyPairSync } from 'node:crypto'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  createProvider,
  GOOGLE_MEET_DEFAULT_TOKEN_URL,
  GoogleMeetApiError,
  type GoogleMeetVideoMeetingsConfig,
} from '../index.js'
import {
  ACCESS_TOKEN,
  jsonResponse,
  meetEvent,
  mockFetch,
  NOW,
  queueToken,
  sent,
  sentForm,
} from './helpers.js'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

const BOND = 'video-meetings-google-meet'
const EVENT_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events/evt123'
const SA_EMAIL = 'meet-bot@acme-project.iam.gserviceaccount.com'

const { privateKey: PRIVATE_KEY, publicKey: PUBLIC_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
})

const serviceAccountJson = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({
    type: 'service_account',
    project_id: 'acme-project',
    private_key_id: 'key-id-1',
    // Literal "\n" escapes, the way keys often arrive through env files.
    private_key: PRIVATE_KEY.replace(/\n/g, '\\n'),
    client_email: SA_EMAIL,
    token_uri: GOOGLE_MEET_DEFAULT_TOKEN_URL,
    ...overrides,
  })

interface DecodedJwt {
  header: Record<string, unknown>
  claims: Record<string, unknown>
  verified: boolean
}

const decodeJwt = (jwt: string): DecodedJwt => {
  const [header = '', claims = '', signature = ''] = jwt.split('.')
  const verifier = createVerify('RSA-SHA256')
  verifier.update(`${header}.${claims}`)
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString('utf8')) as Record<
      string,
      unknown
    >,
    verified: verifier.verify(PUBLIC_KEY, Buffer.from(signature, 'base64url')),
  }
}

describe('@molecule/api-video-meetings-google-meet credentials', () => {
  const originalEnv = process.env
  let clock = NOW

  const makeProvider = (
    config: GoogleMeetVideoMeetingsConfig = {},
  ): ReturnType<typeof createProvider> => createProvider({ now: () => clock, ...config })

  const queueEvent = (): void => {
    mockFetch.mockResolvedValueOnce(jsonResponse(200, meetEvent()))
  }

  const setOAuthEnv = (): void => {
    process.env.GOOGLE_MEET_CLIENT_ID = 'client-123.apps.googleusercontent.com'
    process.env.GOOGLE_MEET_CLIENT_SECRET = 'GOCSPX-secret'
    process.env.GOOGLE_MEET_REFRESH_TOKEN = '1//refresh-token'
  }

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    clock = NOW
    process.env = { ...originalEnv }
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('GOOGLE_MEET_')) delete process.env[key]
    }
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('missing configuration', () => {
    it('throws configNotConfiguredError for GOOGLE_MEET_CLIENT_ID when nothing is set', async () => {
      const error = await makeProvider()
        .getMeeting('evt123')
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      const message = (error as Error).message
      expect(message).toContain('GOOGLE_MEET_CLIENT_ID is not set')
      expect(message).toContain('Google Meet scheduling is disabled')
      expect(message).toContain('GOOGLE_MEET_SERVICE_ACCOUNT_JSON')
      expect(message).toContain('https://console.cloud.google.com/apis/credentials')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it.each([
      ['GOOGLE_MEET_CLIENT_SECRET', ['GOOGLE_MEET_CLIENT_ID', 'GOOGLE_MEET_REFRESH_TOKEN']],
      ['GOOGLE_MEET_REFRESH_TOKEN', ['GOOGLE_MEET_CLIENT_ID', 'GOOGLE_MEET_CLIENT_SECRET']],
      ['GOOGLE_MEET_CLIENT_ID', ['GOOGLE_MEET_CLIENT_SECRET', 'GOOGLE_MEET_REFRESH_TOKEN']],
    ])('names %s when it is the missing OAuth key', async (missing, present) => {
      for (const key of present) process.env[key] = 'set'

      await expect(makeProvider().listMeetings('me')).rejects.toMatchObject({
        statusCode: 503,
        errorKey: 'config.notConfigured',
        message: expect.stringContaining(`${missing} is not set`),
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reads the environment on each call, not at creation', async () => {
      const meet = makeProvider()
      await expect(meet.getMeeting('evt123')).rejects.toMatchObject({ statusCode: 503 })

      setOAuthEnv()
      queueToken()
      queueEvent()

      await expect(meet.getMeeting('evt123')).resolves.toMatchObject({ id: 'evt123' })
    })
  })

  describe('caller-supplied access token', () => {
    it('uses a static token without any token exchange', async () => {
      setOAuthEnv()
      queueEvent()

      await makeProvider({ accessToken: 'ya29.static' }).getMeeting('evt123')

      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(sent(0).url).toBe(EVENT_URL)
      expect(sent(0).headers.get('authorization')).toBe('Bearer ya29.static')
    })

    it('calls a token resolver before every request', async () => {
      const resolver = vi.fn(async () => 'ya29.user')
      queueEvent()
      queueEvent()
      const meet = makeProvider({ accessToken: resolver })

      await meet.getMeeting('evt123')
      await meet.getMeeting('evt123')

      expect(resolver).toHaveBeenCalledTimes(2)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(sent(1).headers.get('authorization')).toBe('Bearer ya29.user')
    })

    it('rejects an empty token with a TypeError', async () => {
      await expect(makeProvider({ accessToken: () => '' }).getMeeting('evt123')).rejects.toThrow(
        TypeError,
      )
      await expect(makeProvider({ accessToken: '' }).getMeeting('evt123')).rejects.toThrow(
        /config\.accessToken resolved to an empty value/,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('OAuth refresh token', () => {
    it('prefers config credentials over the environment', async () => {
      setOAuthEnv()
      queueToken()
      queueEvent()

      await makeProvider({
        refreshToken: '1//tenant-token',
        clientSecret: 'GOCSPX-config',
        tokenUrl: 'https://auth.example/token',
      }).getMeeting('evt123')

      expect(sent(0).url).toBe('https://auth.example/token')
      expect(Object.fromEntries(sentForm(0))).toEqual({
        grant_type: 'refresh_token',
        client_id: 'client-123.apps.googleusercontent.com',
        client_secret: 'GOCSPX-config',
        refresh_token: '1//tenant-token',
      })
      expect(sent(0).redirect).toBe('error')
      expect(sent(1).headers.get('authorization')).toBe(`Bearer ${ACCESS_TOKEN}`)
    })

    it('caches the token until 60 s before it expires', async () => {
      setOAuthEnv()
      const meet = makeProvider()
      queueToken('ya29.one', 3600)
      queueEvent()
      queueEvent()
      queueToken('ya29.two', 3600)
      queueEvent()

      await meet.getMeeting('evt123')
      clock = NOW + (3600 - 61) * 1000
      await meet.getMeeting('evt123')
      clock = NOW + (3600 - 59) * 1000
      await meet.getMeeting('evt123')

      const urls = mockFetch.mock.calls.map(([input]) => String(input))
      expect(urls).toEqual([
        GOOGLE_MEET_DEFAULT_TOKEN_URL,
        EVENT_URL,
        EVENT_URL,
        GOOGLE_MEET_DEFAULT_TOKEN_URL,
        EVENT_URL,
      ])
      expect(sent(2).headers.get('authorization')).toBe('Bearer ya29.one')
      expect(sent(4).headers.get('authorization')).toBe('Bearer ya29.two')
    })

    it('assumes a one-hour lifetime when expires_in is missing', async () => {
      setOAuthEnv()
      const meet = makeProvider()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { access_token: 'ya29.nolife' }))
      queueEvent()
      queueEvent()

      await meet.getMeeting('evt123')
      clock = NOW + 3500 * 1000
      await meet.getMeeting('evt123')

      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(sent(2).headers.get('authorization')).toBe('Bearer ya29.nolife')
    })

    it('shares one in-flight exchange between concurrent calls', async () => {
      setOAuthEnv()
      queueToken()
      queueEvent()
      queueEvent()
      const meet = makeProvider()

      await Promise.all([meet.getMeeting('evt123'), meet.getMeeting('evt123')])

      const tokenCalls = mockFetch.mock.calls.filter(
        ([input]) => String(input) === GOOGLE_MEET_DEFAULT_TOKEN_URL,
      )
      expect(tokenCalls).toHaveLength(1)
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it('exchanges again when the refresh token in the environment changes', async () => {
      setOAuthEnv()
      const meet = makeProvider()
      queueToken('ya29.old')
      queueEvent()
      queueToken('ya29.new')
      queueEvent()

      await meet.getMeeting('evt123')
      process.env.GOOGLE_MEET_REFRESH_TOKEN = '1//rotated'
      await meet.getMeeting('evt123')

      expect(sentForm(2).get('refresh_token')).toBe('1//rotated')
      expect(sent(3).headers.get('authorization')).toBe('Bearer ya29.new')
    })

    it('throws GoogleMeetApiError on invalid_grant and reports it as authenticate', async () => {
      setOAuthEnv()
      mockFetch.mockResolvedValueOnce(
        jsonResponse(400, {
          error: 'invalid_grant',
          error_description: 'Token has been expired or revoked.',
        }),
      )

      const error = await makeProvider()
        .createMeeting({ topic: 'X', startTime: new Date(NOW) })
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(GoogleMeetApiError)
      expect(error).toMatchObject({
        status: 400,
        code: 'invalid_grant',
        source: 'oauth',
        body: {
          message: 'Token has been expired or revoked.',
          reason: 'invalid_grant',
          status: undefined,
        },
        message: 'Google OAuth token error 400 (invalid_grant): Token has been expired or revoked.',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'authenticate',
        error: { name: 'GoogleMeetHttp400' },
        detail: 'invalid_grant',
      })
    })

    it('rejects a token response without an access_token', async () => {
      setOAuthEnv()
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { token_type: 'Bearer' }))

      await expect(makeProvider().getMeeting('evt123')).rejects.toMatchObject({
        name: 'GoogleMeetApiError',
        status: 200,
        code: 'invalidResponse',
        source: 'oauth',
      })
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'authenticate',
        error: { name: 'GoogleMeetHttp200' },
        detail: 'invalidResponse',
      })
    })

    it('reports a network failure on the token endpoint', async () => {
      setOAuthEnv()
      const networkError = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(networkError)

      await expect(makeProvider().getMeeting('evt123')).rejects.toBe(networkError)
      expect(trackBondFailure).toHaveBeenCalledExactlyOnceWith({
        bond: BOND,
        operation: 'authenticate',
        error: networkError,
      })
    })

    it('retries the exchange on the next call after a failed one', async () => {
      setOAuthEnv()
      const meet = makeProvider()
      mockFetch.mockResolvedValueOnce(jsonResponse(500, { error: 'internal_failure' }))
      queueToken()
      queueEvent()

      await expect(meet.getMeeting('evt123')).rejects.toMatchObject({ status: 500 })
      await expect(meet.getMeeting('evt123')).resolves.toMatchObject({ id: 'evt123' })
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })
  })

  describe('service account', () => {
    it('signs an RS256 JWT assertion and impersonates the configured user', async () => {
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON = serviceAccountJson()
      process.env.GOOGLE_MEET_IMPERSONATE_EMAIL = 'host@acme.example'
      queueToken('ya29.service')
      queueEvent()

      await makeProvider().getMeeting('evt123')

      expect(sent(0).url).toBe(GOOGLE_MEET_DEFAULT_TOKEN_URL)
      expect(sent(0).method).toBe('POST')
      const form = sentForm(0)
      expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
      const jwt = decodeJwt(form.get('assertion') ?? '')
      expect(jwt.verified).toBe(true)
      expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'key-id-1' })
      expect(jwt.claims).toEqual({
        iss: SA_EMAIL,
        scope: 'https://www.googleapis.com/auth/calendar.events',
        aud: GOOGLE_MEET_DEFAULT_TOKEN_URL,
        iat: NOW / 1000,
        exp: NOW / 1000 + 3600,
        sub: 'host@acme.example',
      })
      expect(sent(1).headers.get('authorization')).toBe('Bearer ya29.service')
    })

    it('omits sub without impersonation and caches the service-account token', async () => {
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON = serviceAccountJson({
        private_key_id: undefined,
      })
      queueToken()
      queueEvent()
      queueEvent()
      const meet = makeProvider()

      await meet.getMeeting('evt123')
      await meet.getMeeting('evt123')

      const jwt = decodeJwt(sentForm(0).get('assertion') ?? '')
      expect(jwt.claims).not.toHaveProperty('sub')
      expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' })
      expect(mockFetch).toHaveBeenCalledTimes(3)
    })

    it("honours the key's token_uri, and config.tokenUrl over it", async () => {
      const key = serviceAccountJson({ token_uri: 'https://oauth.example/token' })
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON = key
      queueToken()
      queueEvent()
      queueToken()
      queueEvent()

      await makeProvider().getMeeting('evt123')
      await makeProvider({ tokenUrl: 'https://override.example/token' }).getMeeting('evt123')

      expect(sent(0).url).toBe('https://oauth.example/token')
      expect(decodeJwt(sentForm(0).get('assertion') ?? '').claims.aud).toBe(
        'https://oauth.example/token',
      )
      expect(sent(2).url).toBe('https://override.example/token')
      expect(decodeJwt(sentForm(2).get('assertion') ?? '').claims.aud).toBe(
        'https://override.example/token',
      )
    })

    it('accepts a parsed key object and an impersonated user in config', async () => {
      queueToken()
      queueEvent()

      await makeProvider({
        serviceAccountJson: { client_email: SA_EMAIL, private_key: PRIVATE_KEY },
        impersonateEmail: 'config-host@acme.example',
      }).getMeeting('evt123')

      const jwt = decodeJwt(sentForm(0).get('assertion') ?? '')
      expect(jwt.verified).toBe(true)
      expect(jwt.claims.sub).toBe('config-host@acme.example')
    })

    it('prefers GOOGLE_MEET_SERVICE_ACCOUNT_JSON over the OAuth environment trio', async () => {
      setOAuthEnv()
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON = serviceAccountJson()
      queueToken()
      queueEvent()

      await makeProvider().getMeeting('evt123')

      expect(sentForm(0).get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    })

    it('prefers an explicit config.refreshToken over GOOGLE_MEET_SERVICE_ACCOUNT_JSON', async () => {
      setOAuthEnv()
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON = serviceAccountJson()
      queueToken()
      queueEvent()

      await makeProvider({ refreshToken: '1//tenant' }).getMeeting('evt123')

      expect(sentForm(0).get('grant_type')).toBe('refresh_token')
      expect(sentForm(0).get('refresh_token')).toBe('1//tenant')
    })

    it('rejects malformed JSON without quoting the key material', async () => {
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON =
        '{"private_key": "-----BEGIN ' + 'PRIVATE KEY-----SECRETBYTES'

      const error = await makeProvider()
        .getMeeting('evt123')
        .catch((caught: unknown) => caught)

      expect(error).toBeInstanceOf(Error)
      const message = (error as Error).message
      expect(message).toContain('GOOGLE_MEET_SERVICE_ACCOUNT_JSON is not a service account key')
      expect(message).not.toContain('SECRETBYTES')
      expect((error as Error).cause).toBeUndefined()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it.each([
      ['client_email', { client_email: undefined }],
      ['private_key', { private_key: undefined }],
    ])('names a missing %s', async (field, overrides) => {
      process.env.GOOGLE_MEET_SERVICE_ACCOUNT_JSON = serviceAccountJson(overrides)

      await expect(makeProvider().getMeeting('evt123')).rejects.toThrow(
        `GOOGLE_MEET_SERVICE_ACCOUNT_JSON is missing "${field}"`,
      )
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('explains a private key that cannot sign', async () => {
      await expect(
        makeProvider({
          serviceAccountJson: { client_email: SA_EMAIL, private_key: 'not a pem key' },
        }).getMeeting('evt123'),
      ).rejects.toThrow(/private_key could not sign/)
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })
})
