/**
 * Tests for the Google reCAPTCHA CAPTCHA provider.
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
import { getSecretDefinition, validate } from '@molecule/api-secrets'

import {
  captchaRecaptchaSecretDefinitions,
  createProvider,
  getSiteKey,
  provider,
  RECAPTCHA_ACTION_MISMATCH,
  RECAPTCHA_DEFAULT_BASE_URL,
  RECAPTCHA_DEFAULT_MIN_SCORE,
  RECAPTCHA_HOSTNAME_MISMATCH,
  RECAPTCHA_MIN_SCORE_PATTERN,
  RECAPTCHA_SCORE_BELOW_THRESHOLD,
  RECAPTCHA_TIMEOUT_MS,
  RecaptchaApiError,
  type RecaptchaConfig,
  siteverify,
} from '../index.js'

// Mock the global fetch the client uses (no SDK — the bond is dependency-free).
const mockFetch = vi.fn<(input: string | URL | Request, init?: RequestInit) => Promise<Response>>()

const SECRET = 'test-recaptcha-secret-key'

const { verify } = provider

/**
 * Builds a JSON `Response` the way reCAPTCHA answers.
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
 * Builds reCAPTCHA's body for an accepted v3 token.
 * @param overrides - Fields to change or add (`undefined` removes one).
 * @returns The 200 response.
 */
const v3Pass = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    success: true,
    score: 0.9,
    action: 'signup',
    challenge_ts: '2026-12-17T15:44:00Z',
    hostname: 'app.example.com',
    ...overrides,
  })

/**
 * Builds reCAPTCHA's body for an accepted v2 token (no score, no action).
 * @param overrides - Fields to change or add (`undefined` removes one).
 * @returns The 200 response.
 */
const v2Pass = (overrides: Record<string, unknown> = {}): Response =>
  jsonResponse(200, {
    success: true,
    challenge_ts: '2026-12-17T15:44:00Z',
    hostname: 'app.example.com',
    ...overrides,
  })

/**
 * Builds reCAPTCHA's body for a rejected token.
 * @param codes - The `error-codes` reCAPTCHA reports.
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

describe('@molecule/api-captcha-recaptcha', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.RECAPTCHA_SECRET_KEY = SECRET
    delete process.env.RECAPTCHA_SITE_KEY
    delete process.env.RECAPTCHA_MIN_SCORE
    delete process.env.RECAPTCHA_BASE_URL
    unbond(BOND_TYPE)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('request', () => {
    it('POSTs the form-encoded secret and token to siteverify', async () => {
      mockFetch.mockResolvedValue(v3Pass())

      await verify({ token: 'token-1' })

      const { url, init, headers, form } = onlyRequest()
      expect(url).toBe('https://www.google.com/recaptcha/api/siteverify')
      expect(RECAPTCHA_DEFAULT_BASE_URL).toBe('https://www.google.com/recaptcha/api')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(headers.get('accept')).toBe('application/json')
      expect(typeof init.body).toBe('string')
      expect(form).toEqual({ secret: SECRET, response: 'token-1' })
    })

    it('keeps the secret out of the URL and headers', async () => {
      mockFetch.mockResolvedValue(v3Pass())

      await verify({ token: 'token-1' })

      const { url, headers } = onlyRequest()
      expect(url).not.toContain(SECRET)
      expect([...headers.values()].join(' ')).not.toContain(SECRET)
    })

    it.each([['203.0.113.7'], ['2001:db8::1']])('sends remoteip %s', async (ip) => {
      mockFetch.mockResolvedValue(v3Pass())

      await verify({ token: 'token-1', remoteIp: ip })

      expect(onlyRequest().form).toEqual({ secret: SECRET, response: 'token-1', remoteip: ip })
    })

    it.each([[''], ['unknown'], ['203.0.113.7:51234']])(
      'leaves out a remoteip that is not an IP address (%j)',
      async (ip) => {
        mockFetch.mockResolvedValue(v3Pass())

        await verify({ token: 'token-1', remoteIp: ip })

        expect(onlyRequest().form).toEqual({ secret: SECRET, response: 'token-1' })
      },
    )

    it('never sends expectedAction, expectedHostname or idempotencyKey to Google', async () => {
      mockFetch.mockResolvedValue(v3Pass())

      await verify({
        token: 'token-1',
        expectedAction: 'signup',
        expectedHostname: 'app.example.com',
        idempotencyKey: '7f9d1c9e-4b7a-4e8f-9a53-0d9d0a3f2b11',
      })

      expect(Object.keys(onlyRequest().form).sort()).toEqual(['response', 'secret'])
    })

    it('encodes tokens with reserved characters without corrupting them', async () => {
      mockFetch.mockResolvedValue(v3Pass())

      await verify({ token: 'a+b&c=d e/%' })

      expect(onlyRequest().form.response).toBe('a+b&c=d e/%')
    })

    it('aborts a hung request with a timeout signal', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout')
      mockFetch.mockResolvedValue(v3Pass())

      await verify({ token: 'token-1' })

      expect(timeout).toHaveBeenCalledWith(RECAPTCHA_TIMEOUT_MS)
      expect(RECAPTCHA_TIMEOUT_MS).toBe(10_000)
      expect(onlyRequest().init.signal).toBeInstanceOf(AbortSignal)
      timeout.mockRestore()
    })

    it('honors RECAPTCHA_BASE_URL and trims its trailing slash', async () => {
      process.env.RECAPTCHA_BASE_URL = 'https://www.recaptcha.net/recaptcha/api//'
      mockFetch.mockResolvedValue(v3Pass())

      await verify({ token: 'token-1' })

      expect(onlyRequest().url).toBe('https://www.recaptcha.net/recaptcha/api/siteverify')
    })

    it('reads the secret and base URL on each call, not at import time', async () => {
      mockFetch.mockImplementation(async () => v3Pass())

      await verify({ token: 'token-1' })
      process.env.RECAPTCHA_SECRET_KEY = 'rotated-secret'
      process.env.RECAPTCHA_BASE_URL = 'https://late.example.com'
      await verify({ token: 'token-2' })

      expect(mockFetch).toHaveBeenCalledTimes(2)
      const [input, init] = mockFetch.mock.calls[1] ?? []
      expect(String(input)).toBe('https://late.example.com/siteverify')
      expect(new URLSearchParams(String(init?.body)).get('secret')).toBe('rotated-secret')
    })
  })

  describe('accepted v3 token', () => {
    it('maps the verdict, score included, to the core result', async () => {
      mockFetch.mockResolvedValue(v3Pass())

      const result = await verify({ token: 'token-1' })

      expect(result).toEqual({
        success: true,
        score: 0.9,
        action: 'signup',
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:44:00Z',
      })
      expect(result).not.toHaveProperty('errorCodes')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('exposes the raw verdict from siteverify, apk_package_name included', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, {
          success: true,
          score: 0.7,
          action: 'login',
          challenge_ts: '2026-12-17T15:44:00Z',
          apk_package_name: 'com.example.app',
        }),
      )

      const verdict = await siteverify({ response: 'token-1' })

      expect(verdict).toEqual({
        success: true,
        errorCodes: [],
        score: 0.7,
        action: 'login',
        challengeTs: '2026-12-17T15:44:00Z',
        apkPackageName: 'com.example.app',
      })
    })
  })

  describe('accepted v2 token', () => {
    it('passes with no score, no action and no errorCodes', async () => {
      mockFetch.mockResolvedValue(v2Pass())

      const result = await verify({ token: 'token-1' })

      expect(result).toEqual({
        success: true,
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:44:00Z',
      })
      expect(result).not.toHaveProperty('score')
      expect(result).not.toHaveProperty('action')
    })

    it('is not judged by the score threshold', async () => {
      const strict = createProvider({ minScore: 1 })
      mockFetch.mockResolvedValue(v2Pass())

      expect((await strict.verify({ token: 'token-1' })).success).toBe(true)
    })

    it('passes with expectedAction left unset or set to the empty string', async () => {
      mockFetch.mockImplementation(async () => v2Pass())

      expect((await verify({ token: 'token-1' })).success).toBe(true)
      expect((await verify({ token: 'token-2', expectedAction: '' })).success).toBe(true)
    })

    it('fails closed when an action is expected (v2 tokens carry none)', async () => {
      mockFetch.mockResolvedValue(v2Pass())

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
    })
  })

  describe('v3 score threshold', () => {
    it('defaults to 0.5', () => {
      expect(RECAPTCHA_DEFAULT_MIN_SCORE).toBe(0.5)
    })

    it('fails a score below the default threshold with score-below-threshold', async () => {
      mockFetch.mockResolvedValue(v3Pass({ score: 0.3 }))

      const result = await verify({ token: 'token-1', expectedAction: 'signup' })

      expect(result).toEqual({
        success: false,
        score: 0.3,
        action: 'signup',
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:44:00Z',
        errorCodes: ['score-below-threshold'],
      })
      expect(RECAPTCHA_SCORE_BELOW_THRESHOLD).toBe('score-below-threshold')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('passes a score exactly at the threshold and fails one just below it', async () => {
      mockFetch.mockImplementation(async () => v3Pass({ score: 0.5 }))
      expect((await verify({ token: 'token-1' })).success).toBe(true)

      mockFetch.mockImplementation(async () => v3Pass({ score: 0.49 }))
      expect((await verify({ token: 'token-2' })).success).toBe(false)
    })

    it('fails a score of 0 and passes a score of 1', async () => {
      mockFetch.mockImplementation(async () => v3Pass({ score: 0 }))
      const bot = await verify({ token: 'token-1' })
      expect(bot.success).toBe(false)
      expect(bot.score).toBe(0)

      mockFetch.mockImplementation(async () => v3Pass({ score: 1 }))
      expect((await verify({ token: 'token-2' })).success).toBe(true)
    })

    it('reads RECAPTCHA_MIN_SCORE on each call', async () => {
      mockFetch.mockImplementation(async () => v3Pass({ score: 0.6 }))

      expect((await verify({ token: 'token-1' })).success).toBe(true)
      process.env.RECAPTCHA_MIN_SCORE = '0.7'
      expect((await verify({ token: 'token-2' })).errorCodes).toEqual(['score-below-threshold'])
      process.env.RECAPTCHA_MIN_SCORE = '0.3'
      expect((await verify({ token: 'token-3' })).success).toBe(true)
    })

    it.each([['0'], ['1'], ['1.0'], ['0.5'], ['0.75']])(
      'accepts RECAPTCHA_MIN_SCORE=%s',
      async (value) => {
        process.env.RECAPTCHA_MIN_SCORE = value
        mockFetch.mockResolvedValue(v3Pass({ score: Number(value) }))

        expect((await verify({ token: 'token-1' })).success).toBe(true)
      },
    )

    it('treats an empty RECAPTCHA_MIN_SCORE as unset', async () => {
      process.env.RECAPTCHA_MIN_SCORE = ''
      mockFetch.mockImplementation(async () => v3Pass({ score: 0.4 }))

      expect((await verify({ token: 'token-1' })).errorCodes).toEqual(['score-below-threshold'])
    })

    it.each([['abc'], ['1.5'], ['-0.1'], ['.5'], [' 0.5'], ['0.5x'], ['NaN'], ['Infinity']])(
      'throws a tagged config error for RECAPTCHA_MIN_SCORE=%j before spending the token',
      async (value) => {
        process.env.RECAPTCHA_MIN_SCORE = value

        const error = await rejectionOf(() => verify({ token: 'token-1' }))

        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toContain(
          'RECAPTCHA_MIN_SCORE is not a number from 0 to 1',
        )
        expect(mockFetch).not.toHaveBeenCalled()
        expect(trackBondFailure).not.toHaveBeenCalled()
      },
    )

    it('never echoes a malformed RECAPTCHA_MIN_SCORE (a misplaced secret) in the error', async () => {
      process.env.RECAPTCHA_MIN_SCORE = SECRET

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(`${(error as Error).message} ${JSON.stringify(error)}`).not.toContain(SECRET)
    })

    it('uses createProvider({ minScore }) over RECAPTCHA_MIN_SCORE', async () => {
      process.env.RECAPTCHA_MIN_SCORE = '0.2'
      const strict = createProvider({ minScore: 0.8 })
      mockFetch.mockImplementation(async () => v3Pass({ score: 0.7 }))

      expect((await strict.verify({ token: 'token-1' })).errorCodes).toEqual([
        'score-below-threshold',
      ])
      expect((await verify({ token: 'token-2' })).success).toBe(true)
    })

    it('does not consult a malformed RECAPTCHA_MIN_SCORE when minScore is set in code', async () => {
      process.env.RECAPTCHA_MIN_SCORE = 'abc'
      mockFetch.mockResolvedValue(v3Pass({ score: 0.9 }))

      expect((await createProvider({ minScore: 0.5 }).verify({ token: 't' })).success).toBe(true)
    })

    it('accepts minScore 0 (every v3 score passes)', async () => {
      mockFetch.mockResolvedValue(v3Pass({ score: 0 }))

      expect((await createProvider({ minScore: 0 }).verify({ token: 'token-1' })).success).toBe(
        true,
      )
    })

    it.each([[-0.1], [1.01], [Number.NaN], [Number.POSITIVE_INFINITY]])(
      'rejects createProvider({ minScore: %s })',
      (minScore) => {
        expect(() => createProvider({ minScore })).toThrow(RangeError)
        expect(() => createProvider({ minScore })).toThrow(
          'reCAPTCHA minScore must be a number from 0 to 1',
        )
      },
    )

    it('rejects a string minScore read from untyped config', () => {
      const fromJson: RecaptchaConfig = JSON.parse('{"minScore":"0.5"}')

      expect(() => createProvider(fromJson)).toThrow(RangeError)
    })

    it.each([
      ['a string', '0.9'],
      ['null', null],
      ['a negative number', -0.1],
      ['a number above 1', 1.5],
    ])('throws, never passes, when Google reports a score that is %s', async (_label, score) => {
      mockFetch.mockResolvedValue(v3Pass({ score }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(error).toMatchObject({
        status: 200,
        message: 'reCAPTCHA siteverify returned a score that is not a number from 0 to 1',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-recaptcha',
        operation: 'verify',
        error: { name: 'RecaptchaInvalidResponse' },
      })
    })
  })

  describe('expectedAction', () => {
    it('passes when the action matches', async () => {
      mockFetch.mockResolvedValue(v3Pass({ action: 'login' }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(true)
      expect(result.action).toBe('login')
    })

    it('fails with action-mismatch when the token was issued for another action', async () => {
      mockFetch.mockResolvedValue(v3Pass({ action: 'newsletter' }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result).toEqual({
        success: false,
        score: 0.9,
        action: 'newsletter',
        hostname: 'app.example.com',
        challengeTs: '2026-12-17T15:44:00Z',
        errorCodes: ['action-mismatch'],
      })
      expect(RECAPTCHA_ACTION_MISMATCH).toBe('action-mismatch')
    })

    it('compares actions case-sensitively', async () => {
      mockFetch.mockResolvedValue(v3Pass({ action: 'Login' }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
    })

    it('fails when an action is expected but the v3 token carries none', async () => {
      mockFetch.mockResolvedValue(v3Pass({ action: undefined }))

      const result = await verify({ token: 'token-1', expectedAction: 'login' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
      expect(result).not.toHaveProperty('action')
    })

    it("fails expectedAction '' for a token issued with an action", async () => {
      mockFetch.mockResolvedValue(v3Pass({ action: 'login' }))

      const result = await verify({ token: 'token-1', expectedAction: '' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['action-mismatch'])
    })
  })

  describe('expectedHostname', () => {
    it('passes when the hostname matches, ignoring case', async () => {
      mockFetch.mockResolvedValue(v3Pass({ hostname: 'App.Example.com' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.EXAMPLE.com' })

      expect(result.success).toBe(true)
      expect(result.hostname).toBe('App.Example.com')
    })

    it('fails with hostname-mismatch when the token was solved elsewhere', async () => {
      mockFetch.mockResolvedValue(v3Pass({ hostname: 'evil.example.net' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result).toEqual({
        success: false,
        score: 0.9,
        action: 'signup',
        hostname: 'evil.example.net',
        challengeTs: '2026-12-17T15:44:00Z',
        errorCodes: ['hostname-mismatch'],
      })
      expect(RECAPTCHA_HOSTNAME_MISMATCH).toBe('hostname-mismatch')
    })

    it('does not accept a hostname that merely contains the expected one', async () => {
      mockFetch.mockResolvedValue(v3Pass({ hostname: 'app.example.com.evil.net' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result.success).toBe(false)
    })

    it('fails when a hostname is expected but none is reported', async () => {
      mockFetch.mockResolvedValue(v3Pass({ hostname: undefined }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['hostname-mismatch'])
    })

    it("fails closed for expectedHostname '', even when no hostname is reported", async () => {
      mockFetch.mockImplementation(async () => v3Pass())
      const reported = await verify({ token: 'token-1', expectedHostname: '' })
      expect(reported.success).toBe(false)
      expect(reported.errorCodes).toEqual(['hostname-mismatch'])

      mockFetch.mockImplementation(async () =>
        v3Pass({ hostname: undefined, apk_package_name: 'com.example.app' }),
      )
      const android = await verify({ token: 'token-2', expectedHostname: '' })
      expect(android.success).toBe(false)
      expect(android.errorCodes).toEqual(['hostname-mismatch'])
    })

    it('checks v2 tokens too', async () => {
      mockFetch.mockResolvedValue(v2Pass({ hostname: 'other.test' }))

      const result = await verify({ token: 'token-1', expectedHostname: 'app.example.com' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['hostname-mismatch'])
    })
  })

  describe('combined checks', () => {
    it('reports every failed check together', async () => {
      mockFetch.mockResolvedValue(v3Pass({ score: 0.1, action: 'newsletter', hostname: 'x.test' }))

      const result = await verify({
        token: 'token-1',
        expectedAction: 'login',
        expectedHostname: 'app.example.com',
      })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual([
        'action-mismatch',
        'hostname-mismatch',
        'score-below-threshold',
      ])
    })

    it('passes when the score, action and hostname all match', async () => {
      mockFetch.mockResolvedValue(v3Pass())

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

    it('reports reCAPTCHA codes, not check codes, when the token itself is rejected', async () => {
      mockFetch.mockResolvedValue(rejectResponse('timeout-or-duplicate'))

      const result = await verify({
        token: 'spent-token',
        expectedAction: 'login',
        expectedHostname: 'app.example.com',
      })

      expect(result).toEqual({ success: false, errorCodes: ['timeout-or-duplicate'] })
    })

    it('never turns a rejected token into a pass, whatever its score', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, { success: false, score: 1, 'error-codes': ['invalid-input-response'] }),
      )

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, score: 1, errorCodes: ['invalid-input-response'] })
    })

    it('ignores non-string error codes', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(200, { success: false, 'error-codes': ['bad-request', 7, null] }),
      )

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: ['bad-request'] })
    })

    it('resolves an empty errorCodes list when reCAPTCHA gives none', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { success: false }))

      const result = await verify({ token: 'bad-token' })

      expect(result).toEqual({ success: false, errorCodes: [] })
    })
  })

  describe('empty token', () => {
    it.each([[''], ['   ']])(
      'resolves missing-input-response for %j without calling reCAPTCHA',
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
    it('throws the tagged config-missing error naming RECAPTCHA_SECRET_KEY', async () => {
      delete process.env.RECAPTCHA_SECRET_KEY

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(Error)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toContain('RECAPTCHA_SECRET_KEY is not set')
      expect((error as Error).message).toContain('CAPTCHA verification is disabled')
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('treats an empty secret as missing', async () => {
      process.env.RECAPTCHA_SECRET_KEY = ''

      await expect(verify({ token: 'token-1' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('reports the missing secret even when the token is empty', async () => {
      delete process.env.RECAPTCHA_SECRET_KEY

      await expect(verify({ token: '' })).rejects.toMatchObject({
        errorKey: 'config.notConfigured',
      })
    })
  })

  describe('no verdict', () => {
    it.each([['missing-input-secret'], ['invalid-input-secret']])(
      'throws when a 200 carries %s (not a verdict on the token)',
      async (code) => {
        const body = { success: false, 'error-codes': [code] }
        mockFetch.mockResolvedValue(jsonResponse(200, body))

        const error = await rejectionOf(() => verify({ token: 'token-1' }))

        expect(error).toBeInstanceOf(RecaptchaApiError)
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({
          name: 'RecaptchaApiError',
          status: 200,
          code,
          body,
          message: `reCAPTCHA could not verify the token (${code})`,
        })
        expect(trackBondFailure).toHaveBeenCalledTimes(1)
        expect(trackBondFailure).toHaveBeenCalledWith({
          bond: 'captcha-recaptcha',
          operation: 'verify',
          error: { name: 'RecaptchaNoVerdict' },
          detail: code,
        })
      },
    )

    it('is not tagged with statusCode or errorKey', async () => {
      mockFetch.mockResolvedValue(rejectResponse('invalid-input-secret'))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
    })

    it('throws for a non-2xx JSON response and tracks it with its first code', async () => {
      const body = { success: false, 'error-codes': ['bad-request'] }
      mockFetch.mockResolvedValue(jsonResponse(400, body))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(error).toMatchObject({
        status: 400,
        code: 'bad-request',
        body,
        message: 'reCAPTCHA API error 400 (bad-request)',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-recaptcha',
        operation: 'verify',
        error: { name: 'RecaptchaHttp400' },
        detail: 'bad-request',
      })
    })

    it('throws for a 5xx with a non-JSON body, keeping the start of the body', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: '<html>Bad Gateway</html>',
        message: 'reCAPTCHA API error 502',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-recaptcha',
        operation: 'verify',
        error: { name: 'RecaptchaHttp502' },
      })
    })

    it('throws for an empty non-2xx body', async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 503 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toMatchObject({ status: 503, code: undefined, body: undefined })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('throws RecaptchaApiError for a network failure and tracks it', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(cause)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(error).toMatchObject({
        status: undefined,
        code: undefined,
        body: undefined,
        message: 'reCAPTCHA siteverify request failed before a response arrived',
      })
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-recaptcha',
        operation: 'verify',
        error: { name: 'RecaptchaNetworkError' },
      })
    })

    it('throws RecaptchaApiError for a timeout and tracks it as one', async () => {
      const cause = new DOMException('The operation was aborted due to timeout', 'TimeoutError')
      mockFetch.mockRejectedValue(cause)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect((error as Error).message).toBe('reCAPTCHA siteverify timed out after 10000 ms')
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-recaptcha',
        operation: 'verify',
        error: { name: 'RecaptchaTimeout' },
      })
    })

    it('throws when reading the response body fails', async () => {
      const response = new Response('ignored', { status: 200 })
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('terminated'))
      mockFetch.mockResolvedValue(response)

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'RecaptchaNetworkError' } }),
      )
    })

    it.each([
      ['an HTML page', '<html>captive portal</html>'],
      ['an empty body', ''],
      ['a JSON array', '[]'],
      ['a JSON object without success', '{"hostname":"app.example.com","score":0.9}'],
      ['a non-boolean success', '{"success":"true","score":0.9}'],
    ])('never reads a 200 with %s as a pass', async (_label, text) => {
      mockFetch.mockResolvedValue(new Response(text, { status: 200 }))

      const error = await rejectionOf(() => verify({ token: 'token-1' }))

      expect(error).toBeInstanceOf(RecaptchaApiError)
      expect(error).toMatchObject({
        status: 200,
        message: 'reCAPTCHA siteverify returned a body that is not a verdict',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'captcha-recaptcha',
        operation: 'verify',
        error: { name: 'RecaptchaInvalidResponse' },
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
    it('returns undefined when RECAPTCHA_SITE_KEY is not set', () => {
      expect(getSiteKey()).toBeUndefined()
      process.env.RECAPTCHA_SITE_KEY = ''
      expect(getSiteKey()).toBeUndefined()
    })

    it('returns RECAPTCHA_SITE_KEY, read on each call', () => {
      process.env.RECAPTCHA_SITE_KEY = 'site-key-1'
      expect(getSiteKey()).toBe('site-key-1')
      process.env.RECAPTCHA_SITE_KEY = 'site-key-2'
      expect(provider.getSiteKey?.()).toBe('site-key-2')
      expect(createProvider({ minScore: 0.7 }).getSiteKey?.()).toBe('site-key-2')
    })

    it('never returns the secret key', () => {
      expect(getSiteKey()).not.toBe(SECRET)
    })
  })

  describe('provider', () => {
    it('implements the CaptchaProvider shape', () => {
      expect(provider.name).toBe('recaptcha')
      expect(typeof provider.verify).toBe('function')
      expect(provider.getSiteKey).toBe(getSiteKey)
      expect(createProvider().name).toBe('recaptcha')
    })

    it('verifies through the core once bonded', async () => {
      process.env.RECAPTCHA_SITE_KEY = 'site-key-1'
      mockFetch.mockResolvedValue(v3Pass())
      setProvider(provider)

      const result = await verifyCaptcha({ token: 'token-1', expectedAction: 'signup' })

      expect(result.success).toBe(true)
      expect(result.score).toBe(0.9)
      expect(onlyRequest().form).toEqual({ secret: SECRET, response: 'token-1' })
      expect(getProvider()?.getSiteKey?.()).toBe('site-key-1')
    })

    it('fails a low v3 score through the core', async () => {
      mockFetch.mockResolvedValue(v3Pass({ score: 0.1 }))
      setProvider(createProvider({ minScore: 0.5 }))

      const result = await verifyCaptcha({ token: 'token-1', expectedAction: 'signup' })

      expect(result.success).toBe(false)
      expect(result.errorCodes).toEqual(['score-below-threshold'])
    })
  })

  describe('secrets', () => {
    it('defines the secret as required and the rest as optional', () => {
      expect(
        captchaRecaptchaSecretDefinitions.map(({ key, required }) => ({ key, required })),
      ).toEqual([
        { key: 'RECAPTCHA_SECRET_KEY', required: true },
        { key: 'RECAPTCHA_SITE_KEY', required: false },
        { key: 'RECAPTCHA_MIN_SCORE', required: false },
        { key: 'RECAPTCHA_BASE_URL', required: false },
      ])
    })

    it('registers every definition with the secrets registry at import time', () => {
      for (const definition of captchaRecaptchaSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })

    it('gives RECAPTCHA_MIN_SCORE the default the bond applies', () => {
      expect(getSecretDefinition('RECAPTCHA_MIN_SCORE')?.default).toBe(
        String(RECAPTCHA_DEFAULT_MIN_SCORE),
      )
    })

    it('validates RECAPTCHA_MIN_SCORE at boot with the same pattern verify() applies', async () => {
      const definition = getSecretDefinition('RECAPTCHA_MIN_SCORE')
      expect(definition?.pattern).toBe(RECAPTCHA_MIN_SCORE_PATTERN)
      if (!definition) throw new Error('RECAPTCHA_MIN_SCORE is not registered')

      process.env.RECAPTCHA_MIN_SCORE = '0.7'
      expect((await validate([definition]))[0]?.valid).toBe(true)
      process.env.RECAPTCHA_MIN_SCORE = '1.5'
      expect((await validate([definition]))[0]?.valid).toBe(false)
    })

    it("never uses Google's always-pass test key as an example", () => {
      for (const definition of captchaRecaptchaSecretDefinitions) {
        expect(definition.example).not.toMatch(/^6LeIxAcTAAAA/)
      }
    })
  })
})
