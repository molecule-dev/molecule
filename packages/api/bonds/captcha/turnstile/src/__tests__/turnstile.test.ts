/**
 * Tests for the Cloudflare Turnstile CAPTCHA provider.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'
import { unbond } from '@molecule/api-bond'
import { BOND_TYPE, getProvider, setProvider, verifyCaptcha } from '@molecule/api-captcha'
import { getSecretDefinition } from '@molecule/api-secrets'

import {
  captchaTurnstileSecretDefinitions,
  getSiteKey,
  provider,
  siteverify,
  TURNSTILE_ACTION_MISMATCH,
  TURNSTILE_DEFAULT_BASE_URL,
  TURNSTILE_HOSTNAME_MISMATCH,
  TURNSTILE_TIMEOUT_MS,
  TurnstileApiError,
  verify,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const SECRET = 'test-turnstile-secret-key'

/**
 * Builds a JSON `Response` the way Turnstile answers.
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
 * Builds Turnstile's body for an accepted token.
 * @param overrides - Fields to change or add.
 * @returns The 200 response.
 */
const passResponse = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    success: true,
    'error-codes': [],
    challenge_ts: '2026-12-17T15:44:00.568Z',
    hostname: 'app.example.com',
    action: 'signup',
    cdata: '',
    metadata: { interactive: false },
    ...overrides,
  })

/**
 * Builds Turnstile's body for a rejected token.
 * @param codes - The `error-codes` Turnstile reports.
 * @returns The 200 response.
 */
const rejectResponse = (...codes: string[]): Response =>
  jsonResponse(200, { success: false, 'error-codes': codes, messages: [] })

/**
 * Reads the single request the client made.
 * @returns The URL, init, headers and decoded form body of the only fetch call.
 */
const onlyRequest = (): {
  url: string
  init: RequestInit
  headers: Headers
  form: Record<string, string>
} => {
  expect(mockFetch).toHaveBeenCalledTimes(1)
  const [input, init] = mockFetch.mock.calls[0] ?? []
  if (!init) throw new Error('fetch was called without init')
  return {
    url: String(input),
    init,
    headers: new Headers(init.headers),
    form: Object.fromEntries(new URLSearchParams(String(init.body))),
  }
}

/**
 * Runs a verification that must throw and returns what it threw.
 * @param run - The call expected to reject.
 * @returns The rejection value.
 */
const rejectionOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run()
  } catch (error) {
    return error
  }
  throw new Error('expected the call to reject, but it resolved')
}

describe('@molecule/api-captcha-turnstile', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.TURNSTILE_SECRET_KEY = SECRET
    delete process.env.TURNSTILE_SITE_KEY
    delete process.env.TURNSTILE_BASE_URL
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('request', () => {
    it('POSTs the form-encoded secret and token to siteverify', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1' })

      const { url, init, headers, form } = onlyRequest()
      expect(url).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify')
      expect(TURNSTILE_DEFAULT_BASE_URL).toBe('https://challenges.cloudflare.com/turnstile/v0')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(headers.get('accept')).toBe('application/json')
      expect(typeof init.body).toBe('string')
      expect(form).toEqual({ secret: SECRET, response: 'token-1' })
    })

    it('keeps the secret out of the URL and headers', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1' })

      const { url, headers } = onlyRequest()
      expect(url).not.toContain(SECRET)
      expect([...headers.values()].join(' ')).not.toContain(SECRET)
    })

    it('sends remoteip and idempotency_key when provided', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({
        token: 'token-1',
        remoteIp: '203.0.113.7',
        idempotencyKey: '7f9d1c9e-4b7a-4e8f-9a53-0d9d0a3f2b11',
      })

      expect(onlyRequest().form).toEqual({
        secret: SECRET,
        response: 'token-1',
        remoteip: '203.0.113.7',
        idempotency_key: '7f9d1c9e-4b7a-4e8f-9a53-0d9d0a3f2b11',
      })
    })

    it('omits empty optional fields', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1', remoteIp: '', idempotencyKey: '' })

      expect(onlyRequest().form).toEqual({ secret: SECRET, response: 'token-1' })
    })

    it('never sends expectedAction or expectedHostname to Turnstile', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({
        token: 'token-1',
        expectedAction: 'signup',
        expectedHostname: 'app.example.com',
      })

      expect(Object.keys(onlyRequest().form).sort()).toEqual(['response', 'secret'])
    })

    it('encodes tokens with reserved characters without corrupting them', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'a+b&c=d e/%' })

      expect(onlyRequest().form.response).toBe('a+b&c=d e/%')
    })

    it('aborts a hung request with a timeout signal', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1' })

      expect(timeout).toHaveBeenCalledWith(TURNSTILE_TIMEOUT_MS)
      expect(TURNSTILE_TIMEOUT_MS).toBe(10_000)
      expect(onlyRequest().init.signal).toBeInstanceOf(AbortSignal)
      timeout.mockRestore()
    })

    it('honors TURNSTILE_BASE_URL and trims its trailing slash', async () => {
      process.env.TURNSTILE_BASE_URL = 'https://turnstile-proxy.example.com/v0//'
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1' })

      expect(onlyRequest().url).toBe('https://turnstile-proxy.example.com/v0/siteverify')
    })

    it('reads the secret and base URL on each call, not at import time', async () => {
      mockFetch.mockImplementation(async () => passResponse())

      await verify({ token: 'token-1' })
      process.env.TURNSTILE_SECRET_KEY = 'rotated-secret'
      process.env.TURNSTILE_BASE_URL = 'https://late.example.com'
      await verify({ token: 'token-2' })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const [input, init] = mockFetch.mock.calls[1] ?? []
      expect(String(input)).toBe('https://late.example.com/siteverify')
      expect(new URLSearchParams(String(init?.body)).get('secret')).toBe('rotated-secret')
    })
  })

  describe('accepted token', () => {
    it('maps the verdict to the core result', async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({ token: 'token-1' })

      expect(result).toEqual({
        success: true,
        action: 'signup',
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:44:00.568Z',
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('reports no score and no errorCodes', async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({ token: 'token-1' })

      expect(result).not.toHaveProperty('score')
      expect(result).not.toHaveProperty('errorCodes')
    })

    it('omits fields Turnstile did not report', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          success: true,
          'error-codes': [],
          challenge_ts: '2026-12-17T15:44:00.568Z',
          hostname: 'example.com',
          metadata: { result_with_testing_key: true },
        }),
      )

      const result = await verify({ token: 'XXXX.DUMMY.TOKEN.XXXX' })

      expect(result).toEqual({
        success: true,
        hostname: 'example.com',
        challengeTs: '2026-12-17T15:44:00.568Z',
      })
    })

    it('exposes cdata on the raw siteverify verdict', async () => {
      mockFetch.mockResolvedValue(passResponse({ cdata: 'session-42' }))

      const verdict = await siteverify({ response: 'token-1' })

      expect(verdict).toEqual({
        success: true,
        errorCodes: [],
        challengeTs: '2026-12-17T15:44:00.568Z',
        hostname: 'app.example.com',
        action: 'signup',
        cdata: 'session-42',
      })
    })
  })

  describe('expectedAction', () => {
    it('passes when the action matches', async () => {
      mockFetch.mockResolvedValue(passResponse({ action: 'login' }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(true)
      expect(result.action).toBe('login')
    })

    it('fails with action-mismatch when the token was issued for another action', async () => {
      mockFetch.mockResolvedValue(passResponse({ action: 'newsletter' }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result).toEqual({
        success: false,
        action: 'newsletter',
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:44:00.568Z',
        errorCodes: ['action-mismatch'],
      })
      expect(TURNSTILE_ACTION_MISMATCH).toBe('action-mismatch')
    })

    it('compares actions case-sensitively', async () => {
      mockFetch.mockResolvedValue(passResponse({ action: 'Login' }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
    })

    it('fails when an action is expected but the token carries none', async () => {
      mockFetch.mockResolvedValue(passResponse({ action: undefined }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
      expect(result).not.toHaveProperty('action')
    })

    it("treats expectedAction '' as expecting a widget with no action", async () => {
      mockFetch.mockImplementation(async () => passResponse({ action: '' }))
      expect((await verify({ token: 'token-1', expectedAction: '' })).success).toBe(true)

      mockFetch.mockImplementation(async () => passResponse({ action: 'login' }))
      const result = await verify({ token: 'token-2', expectedAction: '' })
      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
    })
  })

  describe('expectedHostname', () => {
    it('passes when the hostname matches, ignoring case', async () => {
      mockFetch.mockResolvedValue(passResponse({ hostname: 'App.Example.com' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.EXAMPLE.com' })

      expect(result.success).toBe(true)
      expect(result.hostname).toBe('App.Example.com')
    })

    it('fails with hostname-mismatch when the token was solved elsewhere', async () => {
      mockFetch.mockResolvedValue(passResponse({ hostname: 'evil.example.net' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result).toEqual({
        success: false,
        action: 'signup',
        hostname: 'evil.example.net',
        challengeTs: '2026-12-17T15:44:00.568Z',
        errorCodes: ['hostname-mismatch'],
      })
      expect(TURNSTILE_HOSTNAME_MISMATCH).toBe('hostname-mismatch')
    })

    it('does not accept a hostname that merely contains the expected one', async () => {
      mockFetch.mockResolvedValue(passResponse({ hostname: 'app.example.com.evil.net' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result.success).toBe(false)
    })

    it('fails when a hostname is expected but none is reported', async () => {
      mockFetch.mockResolvedValue(passResponse({ hostname: undefined }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['hostname-mismatch'])
    })

    it("fails closed for expectedHostname ''", async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({ token: 'token-1', expectedHostname: '' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['hostname-mismatch'])
    })

    it('reports both mismatches together', async () => {
      mockFetch.mockResolvedValue(passResponse({ action: 'newsletter', hostname: 'other.test' }))

      const result = await verify({
        token: 'token-1',
        expectedAction: 'login',
        expectedHostname: 'app.example.com',
      })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch', 'hostname-mismatch'])
    })

    it('passes when both expected values match', async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({
        token: 'token-1',
        expectedAction: 'signup',
        expectedHostname: 'app.example.com',
      })

      expect(result.success).toBe(true)
    })
  })

  describe('rejected token', () => {
    it.each([
      ['invalid-input-response'],
      ['timeout-or-duplicate'],
      ['missing-input-response'],
      ['bad-request'],
    ])('resolves success:false with %s instead of throwing', async (code) => {
      mockFetch.mockResolvedValue(rejectResponse(code))

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: [code] })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('reports Turnstile codes, not mismatch codes, when the token itself is rejected', async () => {
      mockFetch.mockResolvedValue(rejectResponse('timeout-or-duplicate'))

      const result = await verify({
        token: 'spent-token',
        expectedAction: 'login',
        expectedHostname: 'app.example.com',
      })

      expect(result).toEqual({ success: false, errorCodes: ['timeout-or-duplicate'] })
    })

    it('ignores non-string error codes', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, { success: false, 'error-codes': ['bad-request', 7, null] }),
      )

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: ['bad-request'] })
    })

    it('resolves an empty errorCodes list when Turnstile gives none', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { success: false }))

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: [] })
    })
  })

  describe('empty token', () => {
    it.each([[''], ['   ']])(
      'resolves missing-input-response for %j without calling Turnstile',
      async (token) => {
        const result = await verify({ token })

        expect(result).toEqual({ success: false, errorCodes: ['missing-input-response'] })
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailure).not.toHaveBeenCalled()
      },
    )

    it('treats a token missing at runtime (an absent form field) the same way', async () => {
      const requestBody: Record<string, unknown> = {}

      const result = await verify({ token: requestBody.captchaToken as string })

      expect(result).toEqual({ success: false, errorCodes: ['missing-input-response'] })
      expect(mockFetch).not.toHaveBeenCalled()
    })
  })

  describe('missing secret', () => {
    it('throws the tagged config-missing error naming TURNSTILE_SECRET_KEY', async () => {
      delete process.env.TURNSTILE_SECRET_KEY

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('TURNSTILE_SECRET_KEY is not set')
      expect((error as Error).message).toContain('CAPTCHA verification is disabled')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats an empty secret as missing', async () => {
      process.env.TURNSTILE_SECRET_KEY = ''

      await expect(verify({ token: 'token-1' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reports the missing secret even when the token is empty', async () => {
      delete process.env.TURNSTILE_SECRET_KEY

      await expect(verify({ token: '' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
    })
  })

  describe('no verdict', () => {
    it('throws TurnstileApiError for HTTP 400 invalid-input-secret and tracks it', async () => {
      const body = { success: false, 'error-codes': ['invalid-input-secret'], messages: [] }
      mockFetch.mockResolvedValue(jsonResponse(400, body))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({
        name: 'TurnstileApiError',
        status: 400,
        code: 'invalid-input-secret',
        body,
        message: 'Turnstile API error 400 (invalid-input-secret)',
      })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-turnstile',
        operation: 'verify',
        error: { name: 'TurnstileHttp400' },
        detail: 'invalid-input-secret',
      })
    })

    it('is not tagged with statusCode or errorKey', async () => {
      mockFetch.mockResolvedValue(jsonResponse(400, { success: false, 'error-codes': [] }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('throws for a 5xx with a non-JSON body, keeping the start of the body', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: '<html>Bad Gateway</html>',
        message: 'Turnstile API error 502',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-turnstile',
        operation: 'verify',
        error: { name: 'TurnstileHttp502' },
      })
    })

    it('throws for an empty non-2xx body', async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 503 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toMatchObject({ status: 503, code: undefined, body: undefined })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('throws TurnstileApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(cause)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect(error).toMatchObject({
        status: undefined,
        code: undefined,
        body: undefined,
        message: 'Turnstile siteverify request failed before a response arrived',
      })
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-turnstile',
        operation: 'verify',
        error: { name: 'TurnstileNetworkError' },
      })
    })

    it('throws TurnstileApiError for a timeout and tracks it as one', async () => {
      const cause = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      mockFetch.mockRejectedValue(cause)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect((error as Error).message).toBe('Turnstile siteverify timed out after 10000 ms')
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-turnstile',
        operation: 'verify',
        error: { name: 'TurnstileTimeout' },
      })
    })

    it('throws when reading the response body fails', async () => {
      const response = new Response('ignored', { status: 200 })
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated'))
      mockFetch.mockResolvedValue(response)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'TurnstileNetworkError' } }),
      )
    })

    it.each([
      ['an HTML page', '<html>captive portal</html>'],
      ['an empty body', ''],
      ['a JSON array', '[]'],
      ['a JSON object without success', '{"hostname":"app.example.com"}'],
      ['a non-boolean success', '{"success":"true"}'],
    ])('never reads a 200 with %s as a pass', async (_label, text) => {
      mockFetch.mockResolvedValue(new Response(text, { status: 200 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(TurnstileApiError)
      expect(error).toMatchObject({
        status: 200,
        message: 'Turnstile siteverify returned a body that is not a verdict',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-turnstile',
        operation: 'verify',
        error: { name: 'TurnstileInvalidResponse' },
      })
    })

    it.each([['missing-input-secret'], ['invalid-input-secret'], ['internal-error']])(
      'throws when a 200 carries %s (not a verdict on the token)',
      async (code) => {
        mockFetch.mockResolvedValue(rejectResponse(code))

        const error = await rejectionOf(() => verify({ token: 'token-1' }))

        expect(error).toBeInstanceOf(TurnstileApiError)
        expect(error).toMatchObject({
          status: 200,
          code,
          message: `Turnstile could not verify the token (${code})`,
        })
        expect(trackBondFailure).toHaveBeenCalledWith({
          bond: 'captcha-turnstile',
          operation: 'verify',
          error: { name: 'TurnstileNoVerdict' },
          detail: code,
        })
      },
    )

    it('never puts the secret or the token in the error or the telemetry', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(400, { success: false, 'error-codes': ['invalid-input-secret'] }),
      )

      const error = await rejectionOf(() => verify({ token: 'visitor-token-123' }))

      const errorText = `${(error as Error).message} ${JSON.stringify(error)}`
      const telemetry = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
      expect(errorText).not.toContain(SECRET)
      expect(errorText).not.toContain('visitor-token-123')
      expect(telemetry).not.toContain(SECRET)
      expect(telemetry).not.toContain('visitor-token-123')
    })
  })

  describe('getSiteKey', () => {
    it('returns undefined when TURNSTILE_SITE_KEY is not set', () => {
      expect(getSiteKey()).toBeUndefined()
      process.env.TURNSTILE_SITE_KEY = ''
      expect(getSiteKey()).toBeUndefined()
    })

    it('returns TURNSTILE_SITE_KEY, read on each call', () => {
      process.env.TURNSTILE_SITE_KEY = 'site-key-1'
      expect(getSiteKey()).toBe('site-key-1')
      process.env.TURNSTILE_SITE_KEY = 'site-key-2'
      expect(provider.getSiteKey?.()).toBe('site-key-2')
    })

    it('never returns the secret key', () => {
      expect(getSiteKey()).not.toBe(SECRET)
    })
  })

  describe('provider', () => {
    it('implements the CaptchaProvider shape', () => {
      expect(provider.name).toBe('turnstile')
      expect(provider.verify).toBe(verify)
      expect(provider.getSiteKey).toBe(getSiteKey)
    })

    it('verifies through the core once bonded', async () => {
      process.env.TURNSTILE_SITE_KEY = 'site-key-1'
      mockFetch.mockResolvedValue(passResponse())
      setProvider(provider)

      const result = await verifyCaptcha({ token: 'token-1', expectedAction: 'signup' })

      expect(result.success).toBe(true)
      expect(onlyRequest().form).toEqual({ secret: SECRET, response: 'token-1' })
      expect(getProvider()?.getSiteKey?.()).toBe('site-key-1')
    })
  })

  describe('secrets', () => {
    it('defines the secret as required and the site key and base URL as optional', () => {
      expect(
        captchaTurnstileSecretDefinitions.map(({ key, required }) => ({ key, required })),
      ).toEqual([
        { key: 'TURNSTILE_SECRET_KEY', required: true },
        { key: 'TURNSTILE_SITE_KEY', required: false },
        { key: 'TURNSTILE_BASE_URL', required: false },
      ])
    })

    it('registers every definition with the secrets registry at import time', () => {
      for (const definition of captchaTurnstileSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })

    it('never uses an always-pass dummy key as an example', () => {
      for (const definition of captchaTurnstileSecretDefinitions) {
        expect(definition.example).not.toMatch(/^[123]x0+/)
      }
    })
  })
})
