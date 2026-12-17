/**
 * Tests for the hCaptcha CAPTCHA provider.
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
  captchaHcaptchaSecretDefinitions,
  getSiteKey,
  HCAPTCHA_DEFAULT_BASE_URL,
  HCAPTCHA_HOSTNAME_MISMATCH,
  HCAPTCHA_TIMEOUT_MS,
  HCaptchaApiError,
  provider,
  siteverify,
  verify,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const SECRET = 'test-hcaptcha-secret-key'

/**
 * Builds a JSON `Response` the way hCaptcha answers.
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
 * Builds hCaptcha's body for an accepted token.
 * @param overrides - Fields to change or add.
 * @returns The 200 response.
 */
const passResponse = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    success: true,
    credit: false,
    hostname: 'app.example.com',
    challenge_ts: '2026-12-17T15:46:04.855Z',
    ...overrides,
  })

/**
 * Builds hCaptcha's body for a rejected token.
 * @param codes - The `error-codes` hCaptcha reports.
 * @returns The 200 response.
 */
const rejectResponse = (...codes: string[]): Response =>
  jsonResponse(200, { success: false, 'error-codes': codes })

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

describe('@molecule/api-captcha-hcaptcha', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.HCAPTCHA_SECRET_KEY = SECRET
    delete process.env.HCAPTCHA_SITE_KEY
    delete process.env.HCAPTCHA_BASE_URL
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
      expect(url).toBe('https://api.hcaptcha.com/siteverify')
      expect(HCAPTCHA_DEFAULT_BASE_URL).toBe('https://api.hcaptcha.com')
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

    it('sends sitekey from HCAPTCHA_SITE_KEY and a valid remoteip', async () => {
      process.env.HCAPTCHA_SITE_KEY = 'site-key-1'
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1', remoteIp: '203.0.113.7' })

      expect(onlyRequest().form).toEqual({
        secret: SECRET,
        response: 'token-1',
        remoteip: '203.0.113.7',
        sitekey: 'site-key-1',
      })
    })

    it.each([['203.0.113.7'], ['2001:db8::1'], ['::1'], ['::ffff:203.0.113.7']])(
      'forwards the IP address %s',
      async (remoteIp) => {
        mockFetch.mockResolvedValue(passResponse())

        await verify({ token: 'token-1', remoteIp })

        expect(onlyRequest().form.remoteip).toBe(remoteIp)
      },
    )

    it.each([['203.0.113.7:4431'], ['unknown'], ['203.0.113.7, 10.0.0.1'], [''], [' ']])(
      'leaves out remoteip %j, which hCaptcha would fail a valid token for',
      async (remoteIp) => {
        mockFetch.mockResolvedValue(passResponse())

        const result = await verify({ token: 'token-1', remoteIp })

        expect(result.success).toBe(true)
        expect(onlyRequest().form).toEqual({ secret: SECRET, response: 'token-1' })
      },
    )

    it('omits sitekey when HCAPTCHA_SITE_KEY is empty', async () => {
      process.env.HCAPTCHA_SITE_KEY = ''
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1' })

      expect(onlyRequest().form).not.toHaveProperty('sitekey')
    })

    it('never sends expectedHostname, expectedAction or idempotencyKey to hCaptcha', async () => {
      mockFetch.mockResolvedValue(passResponse())

      await verify({
        token: 'token-1',
        expectedAction: 'signup',
        expectedHostname: 'app.example.com',
        idempotencyKey: '7f9d1c9e-4b7a-4e8f-9a53-0d9d0a3f2b11',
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

      expect(timeout).toHaveBeenCalledWith(HCAPTCHA_TIMEOUT_MS)
      expect(HCAPTCHA_TIMEOUT_MS).toBe(10_000)
      expect(onlyRequest().init.signal).toBeInstanceOf(AbortSignal)
      timeout.mockRestore()
    })

    it('honors HCAPTCHA_BASE_URL and trims its trailing slash', async () => {
      process.env.HCAPTCHA_BASE_URL = 'https://hcaptcha-proxy.example.com/api//'
      mockFetch.mockResolvedValue(passResponse())

      await verify({ token: 'token-1' })

      expect(onlyRequest().url).toBe('https://hcaptcha-proxy.example.com/api/siteverify')
    })

    it('reads the secret, site key and base URL on each call, not at import time', async () => {
      mockFetch.mockImplementation(async () => passResponse())

      await verify({ token: 'token-1' })
      process.env.HCAPTCHA_SECRET_KEY = 'rotated-secret'
      process.env.HCAPTCHA_SITE_KEY = 'late-site-key'
      process.env.HCAPTCHA_BASE_URL = 'https://late.example.com'
      await verify({ token: 'token-2' })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const [input, init] = mockFetch.mock.calls[1] ?? []
      const form = new URLSearchParams(String(init?.body))
      expect(String(input)).toBe('https://late.example.com/siteverify')
      expect(form.get('secret')).toBe('rotated-secret')
      expect(form.get('sitekey')).toBe('late-site-key')
    })
  })

  describe('accepted token', () => {
    it('maps the verdict to the core result', async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({ token: 'token-1' })

      expect(result).toEqual({
        success: true,
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:46:04.855Z',
      })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('reports no score, action or errorCodes on a plan without scoring', async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({ token: 'token-1' })

      expect(result).not.toHaveProperty('score')
      expect(result).not.toHaveProperty('action')
      expect(result).not.toHaveProperty('errorCodes')
    })

    it('ignores expectedAction and idempotencyKey (hCaptcha has neither)', async () => {
      mockFetch.mockResolvedValue(passResponse())

      const result = await verify({
        token: 'token-1',
        expectedAction: 'login',
        idempotencyKey: '7f9d1c9e-4b7a-4e8f-9a53-0d9d0a3f2b11',
      })

      expect(result.success).toBe(true)
    })

    it('exposes the raw risk score and its reasons on the siteverify verdict', async () => {
      mockFetch.mockResolvedValue(passResponse({ score: 0.2, score_reason: ['safe', 7] }))

      const verdict = await siteverify({ response: 'token-1' })

      expect(verdict).toEqual({
        success: true,
        errorCodes: [],
        challengeTs: '2026-12-17T15:46:04.855Z',
        hostname: 'app.example.com',
        riskScore: 0.2,
        scoreReasons: ['safe'],
      })
    })
  })

  describe('score', () => {
    it.each([
      [0, 1],
      [0.1, 0.9],
      [0.3, 0.7],
      [0.7, 0.3],
      [0.95, 0.05],
      [1, 0],
    ])('inverts hCaptcha risk %d to human-likelihood %d', async (risk, expected) => {
      mockFetch.mockResolvedValue(passResponse({ score: risk }))

      const result = await verify({ token: 'token-1' })

      expect(result.score).toBe(expected)
    })

    it.each([
      [-0.5, 1],
      [1.5, 0],
    ])('clamps an out-of-range risk %d to %d', async (risk, expected) => {
      mockFetch.mockResolvedValue(passResponse({ score: risk }))

      const result = await verify({ token: 'token-1' })

      expect(result.score).toBe(expected)
    })

    it.each([['0.2'], [null]])('omits the score when hCaptcha sends %j', async (score) => {
      mockFetch.mockResolvedValue(passResponse({ score }))

      const result = await verify({ token: 'token-1' })

      expect(result).not.toHaveProperty('score')
    })

    it('keeps the score on a rejected token', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          success: false,
          'error-codes': ['invalid-input-response'],
          score: 0.9,
        }),
      )

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({
        success: false,
        score: 0.1,
        errorCodes: ['invalid-input-response'],
      })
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
        hostname: 'evil.example.net',
        challengeTs: '2026-12-17T15:46:04.855Z',
        errorCodes: ['hostname-mismatch'],
      })
      expect(HCAPTCHA_HOSTNAME_MISMATCH).toBe('hostname-mismatch')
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

    it("fails the dummy-key hostname 'dummy-key-pass' against a real expected hostname", async () => {
      mockFetch.mockResolvedValue(passResponse({ hostname: 'dummy-key-pass' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result.success).toBe(false)
    })
  })

  describe('rejected token', () => {
    it.each([
      ['invalid-input-response'],
      ['expired-input-response'],
      ['already-seen-response'],
      ['missing-input-response'],
      ['not-using-dummy-secret'],
      ['invalid-remoteip'],
      ['bad-request'],
    ])('resolves success:false with %s instead of throwing', async (code) => {
      mockFetch.mockResolvedValue(rejectResponse(code))

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: [code] })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('reports hCaptcha codes, not a mismatch code, when the token itself is rejected', async () => {
      mockFetch.mockResolvedValue(rejectResponse('expired-input-response'))

      const result = await verify({ token: 'old-token', expectedHostname: 'app.example.com' })

      expect(result).toEqual({ success: false, errorCodes: ['expired-input-response'] })
    })

    it('ignores non-string error codes', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, { success: false, 'error-codes': ['bad-request', 7, null] }),
      )

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: ['bad-request'] })
    })

    it('resolves an empty errorCodes list when hCaptcha gives none', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { success: false }))

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: [] })
    })
  })

  describe('empty token', () => {
    it.each([[''], ['   ']])(
      'resolves missing-input-response for %j without calling hCaptcha',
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
    it('throws the tagged config-missing error naming HCAPTCHA_SECRET_KEY', async () => {
      delete process.env.HCAPTCHA_SECRET_KEY

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('HCAPTCHA_SECRET_KEY is not set')
      expect((error as Error).message).toContain('CAPTCHA verification is disabled')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats an empty secret as missing', async () => {
      process.env.HCAPTCHA_SECRET_KEY = ''

      await expect(verify({ token: 'token-1' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reports the missing secret even when the token is empty', async () => {
      delete process.env.HCAPTCHA_SECRET_KEY

      await expect(verify({ token: '' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
    })
  })

  describe('no verdict', () => {
    it.each([['invalid-input-secret'], ['missing-input-secret'], ['sitekey-secret-mismatch']])(
      'throws HCaptchaApiError when a 200 carries %s and tracks it',
      async (code) => {
        const body = { success: false, 'error-codes': [code] }
        mockFetch.mockResolvedValue(jsonResponse(200, body))

        const error = await rejectionOf(() => verify({ token: 'token-1' }))

        expect(error).toBeInstanceOf(HCaptchaApiError)
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({
          name: 'HCaptchaApiError',
          status: 200,
          code,
          body,
          message: `hCaptcha could not verify the token (${code})`,
        })
        expect(trackBondFailure).toHaveBeenCalledTimes(1)
        expect(trackBondFailure).toHaveBeenCalledWith({
          bond: 'captcha-hcaptcha',
          operation: 'verify',
          error: { name: 'HCaptchaNoVerdict' },
          detail: code,
        })
      },
    )

    it('reports the secret fault as the code even when it is not listed first', async () => {
      mockFetch.mockResolvedValue(rejectResponse('missing-input-response', 'missing-input-secret'))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(error).toMatchObject({ code: 'missing-input-secret' })
    })

    it('throws HCaptchaApiError for a non-2xx response and tracks it', async () => {
      const body = { success: false, 'error-codes': ['bad-request'] }
      mockFetch.mockResolvedValue(jsonResponse(400, body))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(error).toMatchObject({
        status: 400,
        code: 'bad-request',
        body,
        message: 'hCaptcha API error 400 (bad-request)',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-hcaptcha',
        operation: 'verify',
        error: { name: 'HCaptchaHttp400' },
        detail: 'bad-request',
      })
    })

    it('is not tagged with statusCode or errorKey', async () => {
      mockFetch.mockResolvedValue(jsonResponse(500, { success: false }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('throws for a 5xx with a non-JSON body, keeping the start of the body', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: '<html>Bad Gateway</html>',
        message: 'hCaptcha API error 502',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-hcaptcha',
        operation: 'verify',
        error: { name: 'HCaptchaHttp502' },
      })
    })

    it('throws for an empty non-2xx body', async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 503 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toMatchObject({ status: 503, code: undefined, body: undefined })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('throws HCaptchaApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(cause)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(error).toMatchObject({
        status: undefined,
        code: undefined,
        body: undefined,
        message: 'hCaptcha siteverify request failed before a response arrived',
      })
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-hcaptcha',
        operation: 'verify',
        error: { name: 'HCaptchaNetworkError' },
      })
    })

    it('throws HCaptchaApiError for a timeout and tracks it as one', async () => {
      const cause = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      mockFetch.mockRejectedValue(cause)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect((error as Error).message).toBe('hCaptcha siteverify timed out after 10000 ms')
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-hcaptcha',
        operation: 'verify',
        error: { name: 'HCaptchaTimeout' },
      })
    })

    it('throws when reading the response body fails', async () => {
      const response = new Response('ignored', { status: 200 })
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated'))
      mockFetch.mockResolvedValue(response)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'HCaptchaNetworkError' } }),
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

      expect(error).toBeInstanceOf(HCaptchaApiError)
      expect(error).toMatchObject({
        status: 200,
        message: 'hCaptcha siteverify returned a body that is not a verdict',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-hcaptcha',
        operation: 'verify',
        error: { name: 'HCaptchaInvalidResponse' },
      })
    })

    it('never puts the secret or the token in the error or the telemetry', async () => {
      mockFetch.mockResolvedValue(rejectResponse('invalid-input-secret'))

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
    it('returns undefined when HCAPTCHA_SITE_KEY is not set', () => {
      expect(getSiteKey()).toBeUndefined()
      process.env.HCAPTCHA_SITE_KEY = ''
      expect(getSiteKey()).toBeUndefined()
    })

    it('returns HCAPTCHA_SITE_KEY, read on each call', () => {
      process.env.HCAPTCHA_SITE_KEY = 'site-key-1'
      expect(getSiteKey()).toBe('site-key-1')
      process.env.HCAPTCHA_SITE_KEY = 'site-key-2'
      expect(provider.getSiteKey?.()).toBe('site-key-2')
    })

    it('never returns the secret key', () => {
      expect(getSiteKey()).not.toBe(SECRET)
    })
  })

  describe('provider', () => {
    it('implements the CaptchaProvider shape', () => {
      expect(provider.name).toBe('hcaptcha')
      expect(provider.verify).toBe(verify)
      expect(provider.getSiteKey).toBe(getSiteKey)
    })

    it('verifies through the core once bonded', async () => {
      process.env.HCAPTCHA_SITE_KEY = 'site-key-1'
      mockFetch.mockResolvedValue(passResponse())
      setProvider(provider)

      const result = await verifyCaptcha({
        token: 'token-1',
        expectedHostname: 'app.example.com',
      })

      expect(result.success).toBe(true)
      expect(onlyRequest().form).toEqual({
        secret: SECRET,
        response: 'token-1',
        sitekey: 'site-key-1',
      })
      expect(getProvider()?.getSiteKey?.()).toBe('site-key-1')
    })
  })

  describe('secrets', () => {
    it('defines the secret as required and the site key and base URL as optional', () => {
      expect(
        captchaHcaptchaSecretDefinitions.map(({ key, required }) => ({ key, required })),
      ).toEqual([
        { key: 'HCAPTCHA_SECRET_KEY', required: true },
        { key: 'HCAPTCHA_SITE_KEY', required: false },
        { key: 'HCAPTCHA_BASE_URL', required: false },
      ])
    })

    it('registers every definition with the secrets registry at import time', () => {
      for (const definition of captchaHcaptchaSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })

    it('never uses an always-pass dummy key as an example', () => {
      for (const definition of captchaHcaptchaSecretDefinitions) {
        expect(definition.example).not.toMatch(/^0x0+$/)
        expect(definition.example).not.toMatch(/^[1-3]0000000-ffff/)
      }
    })
  })
})
