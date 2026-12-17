/**
 * Tests for the Okta client: configuration resolution and validation, the
 * `fetch` wrapper, error mapping and failure telemetry.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  basicAuthorization,
  OKTA_DEFAULT_AUTH_SERVER_ID,
  OKTA_TIMEOUT_MS,
  OktaApiError,
  oktaRequest,
  redactTokens,
  requireClientId,
  requireClientSecret,
  resolveOktaConfig,
} from '../client.js'
import {
  CLIENT_ID,
  CLIENT_SECRET,
  DOMAIN,
  failureOf,
  ISSUER,
  jsonResponse,
  mockFetch,
  onlyRequest,
  setOktaEnv,
  TOKEN_URL,
} from './helpers.js'

describe('@molecule/api-sso-okta client', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    setOktaEnv()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('resolveOktaConfig', () => {
    it('builds the default authorization server issuer and endpoints from OKTA_DOMAIN', () => {
      expect(OKTA_DEFAULT_AUTH_SERVER_ID).toBe('default')
      expect(resolveOktaConfig()).toEqual({
        domain: DOMAIN,
        authServerId: 'default',
        issuer: ISSUER,
        baseUrl: `https://${DOMAIN}`,
        authorizeUrl: `${ISSUER}/v1/authorize`,
        tokenUrl: `${ISSUER}/v1/token`,
        keysUrl: `${ISSUER}/v1/keys`,
        userInfoUrl: `${ISSUER}/v1/userinfo`,
      })
    })

    it('uses OKTA_AUTH_SERVER_ID and normalizes a padded, upper-case domain', () => {
      process.env.OKTA_DOMAIN = '  Dev-123456.OKTA.com '
      process.env.OKTA_AUTH_SERVER_ID = ' aus1a2b3c4d5e6f7g8h9 '

      const config = resolveOktaConfig()

      expect(config.domain).toBe(DOMAIN)
      expect(config.issuer).toBe(`https://${DOMAIN}/oauth2/aus1a2b3c4d5e6f7g8h9`)
      expect(config.tokenUrl).toBe(`https://${DOMAIN}/oauth2/aus1a2b3c4d5e6f7g8h9/v1/token`)
    })

    it('throws a tagged 503 naming OKTA_DOMAIN when it is not set', () => {
      delete process.env.OKTA_DOMAIN

      expect(() => resolveOktaConfig()).toThrow(
        expect.objectContaining({
          statusCode: 503,
          errorKey: 'config.notConfigured',
          message: expect.stringMatching(/^OKTA_DOMAIN is not set — Okta SSO is disabled\./),
        }),
      )
    })

    it.each([
      ['https://dev-123456.okta.com', 'has a scheme'],
      ['HTTPS://dev-123456.okta.com/', 'has a scheme'],
      ['admin:hunter2@dev-123456.okta.com', 'has credentials'],
      ['dev-123456.okta.com/oauth2/default', 'has a path, query or fragment'],
      ['dev-123456.okta.com?x=1', 'has a path, query or fragment'],
      ['dev-123456.okta.com#frag', 'has a path, query or fragment'],
      ['dev-123456.okta.com\\evil.com', 'has a path, query or fragment'],
      ['dev-123456.okta.com:443', 'has a port or scheme'],
      ['https:dev-123456.okta.com', 'has a port or scheme'],
      ['localhost', 'is not a DNS hostname'],
      ['127.0.0.1', 'is not a DNS hostname'],
      ['dev 123456.okta.com', 'is not a DNS hostname'],
      ['-dev.okta.com', 'is not a DNS hostname'],
      ['dev-.okta.com', 'is not a DNS hostname'],
      ['dev-123456.okta.com.', 'is not a DNS hostname'],
      ['dév.okta.com', 'is not a DNS hostname'],
    ])('rejects OKTA_DOMAIN=%j (%s) without echoing it', (value, problem) => {
      process.env.OKTA_DOMAIN = value

      let message = ''
      try {
        resolveOktaConfig()
      } catch (error) {
        message = error instanceof Error ? error.message : ''
      }

      expect(message).toContain('OKTA_DOMAIN must be')
      expect(message).toContain(problem)
      expect(message).not.toContain(value)
      expect(message).not.toContain('hunter2')
    })

    it.each(['default/../../api', 'aus-1', 'aus 1', 'aus%2F'])(
      'rejects OKTA_AUTH_SERVER_ID=%j (it becomes a URL path segment)',
      (value) => {
        process.env.OKTA_AUTH_SERVER_ID = value

        expect(() => resolveOktaConfig()).toThrow(/OKTA_AUTH_SERVER_ID must be "default"/)
      },
    )

    it('sends requests to OKTA_BASE_URL but keeps the OKTA_DOMAIN issuer', () => {
      process.env.OKTA_BASE_URL = 'https://login.example.com/okta/'

      const config = resolveOktaConfig()

      expect(config.baseUrl).toBe('https://login.example.com/okta')
      expect(config.authorizeUrl).toBe('https://login.example.com/okta/oauth2/default/v1/authorize')
      expect(config.keysUrl).toBe('https://login.example.com/okta/oauth2/default/v1/keys')
      expect(config.issuer).toBe(ISSUER)
    })

    it.each(['http://localhost:8080', 'http://127.0.0.1:9000', 'http://[::1]:9000'])(
      'accepts plain http for the loopback host %s',
      (value) => {
        process.env.OKTA_BASE_URL = value

        expect(resolveOktaConfig().tokenUrl).toBe(`${value}/oauth2/default/v1/token`)
      },
    )

    it.each([
      ['not a url', 'is not an absolute URL'],
      ['/relative/path', 'is not an absolute URL'],
      ['ftp://login.example.com', 'is not an http(s) URL'],
      ['http://login.example.com', 'uses http for a host other than localhost'],
      ['https://' + 'admin:hunter2' + '@login.example.com', 'has credentials'],
      ['https://login.example.com/?x=1', 'has a query or fragment'],
      ['https://login.example.com/#x', 'has a query or fragment'],
      ['https://login.example.com/?', 'has a query or fragment'],
    ])('rejects OKTA_BASE_URL=%j (%s) without echoing it', (value, problem) => {
      process.env.OKTA_BASE_URL = value

      let message = ''
      try {
        resolveOktaConfig()
      } catch (error) {
        message = error instanceof Error ? error.message : ''
      }

      expect(message).toContain('OKTA_BASE_URL must be')
      expect(message).toContain(problem)
      expect(message).not.toContain('hunter2')
    })
  })

  describe('credentials', () => {
    it('reads the client ID and secret on each call, trimmed', () => {
      process.env.OKTA_CLIENT_ID = ` ${CLIENT_ID} `
      expect(requireClientId()).toBe(CLIENT_ID)
      expect(requireClientSecret()).toBe(CLIENT_SECRET)
    })

    it.each(['OKTA_CLIENT_ID', 'OKTA_CLIENT_SECRET'])(
      'throws a tagged 503 naming %s when it is missing or blank',
      (key) => {
        process.env[key] = '   '
        const read = key === 'OKTA_CLIENT_ID' ? requireClientId : requireClientSecret

        expect(read).toThrow(
          expect.objectContaining({
            statusCode: 503,
            errorKey: 'config.notConfigured',
            message: expect.stringContaining(`${key} is not set`),
          }),
        )
      },
    )

    it('form-encodes the Basic credentials as RFC 6749 §2.3.1 requires', () => {
      const header = basicAuthorization('client id', 'p@ss:w+rd/é')
      const decoded = Buffer.from(header.replace(/^Basic /, ''), 'base64').toString('utf8')

      expect(header).toMatch(/^Basic /)
      expect(decoded).toBe('client+id:p%40ss%3Aw%2Brd%2F%C3%A9')
    })
  })

  describe('oktaRequest', () => {
    it("sends Accept: application/json, redirect: 'error' and a timeout signal", async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, { ok: true }))

      const result = await oktaRequest({
        operation: 'getJwks',
        method: 'GET',
        url: `${ISSUER}/v1/keys`,
      })

      const { url, init, headers } = onlyRequest()
      expect(result).toEqual({ status: 200, body: { ok: true } })
      expect(url.toString()).toBe(`${ISSUER}/v1/keys`)
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(init.body).toBeUndefined()
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.get('authorization')).toBeNull()
      expect(headers.get('content-type')).toBeNull()
      expect(OKTA_TIMEOUT_MS).toBe(10_000)
    })

    it('sends a form body and the authorization header when given', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(200, {}))

      await oktaRequest({
        operation: 'exchangeCode',
        method: 'POST',
        url: TOKEN_URL,
        form: new URLSearchParams({ a: '1 2' }),
        authorization: 'Basic abc',
      })

      const { init, headers } = onlyRequest()
      expect(init.body).toBe('a=1+2')
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(headers.get('authorization')).toBe('Basic abc')
    })

    it('maps an OAuth error body to OktaApiError and reports it without the description', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(401, {
          error: 'invalid_client',
          error_description: 'Client authentication failed.',
        }),
      )

      const error = await failureOf(() =>
        oktaRequest({ operation: 'exchangeCode', method: 'POST', url: TOKEN_URL }),
      )

      expect(error).toBeInstanceOf(OktaApiError)
      expect(error).toMatchObject({
        name: 'OktaApiError',
        status: 401,
        code: 'invalid_client',
        body: { error: 'invalid_client', error_description: 'Client authentication failed.' },
        message: 'Okta exchangeCode failed: HTTP 401 (invalid_client)',
      })
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-okta',
        operation: 'exchangeCode',
        error: { name: 'OktaHttp401' },
        detail: 'invalid_client',
      })
    })

    it("reads Okta's API errorCode", async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(404, { errorCode: 'E0000022', errorSummary: 'The endpoint does not exist.' }),
      )

      const error = await failureOf(() =>
        oktaRequest({ operation: 'getJwks', method: 'GET', url: `${ISSUER}/v1/keys` }),
      )

      expect(error).toMatchObject({ status: 404, code: 'E0000022' })
    })

    it('reads the WWW-Authenticate error of a body-less 401', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response('', {
          status: 401,
          headers: {
            'WWW-Authenticate':
              'Bearer authorization_uri="x", error="invalid_token", error_description="The access token is invalid."',
          },
        }),
      )

      const error = await failureOf(() =>
        oktaRequest({ operation: 'getUserInfo', method: 'GET', url: `${ISSUER}/v1/userinfo` }),
      )

      expect(error).toMatchObject({ status: 401, code: 'invalid_token', body: undefined })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'getUserInfo', detail: 'invalid_token' }),
      )
    })

    it('keeps the first 500 characters of a non-JSON error body and reports no detail', async () => {
      mockFetch.mockResolvedValueOnce(
        new Response(`<html>${'x'.repeat(900)}</html>`, { status: 502 }),
      )

      const error = await failureOf(() =>
        oktaRequest({ operation: 'getJwks', method: 'GET', url: `${ISSUER}/v1/keys` }),
      )

      expect(error).toMatchObject({ status: 502, code: undefined })
      expect((error as OktaApiError).body).toHaveLength(500)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-okta',
        operation: 'getJwks',
        error: { name: 'OktaHttp502' },
      })
    })

    it('throws an expected error code without reporting it', async () => {
      mockFetch.mockResolvedValueOnce(jsonResponse(400, { error: 'invalid_grant' }))

      const error = await failureOf(() =>
        oktaRequest({
          operation: 'exchangeCode',
          method: 'POST',
          url: TOKEN_URL,
          expectedErrorCodes: ['invalid_grant'],
        }),
      )

      expect(error).toMatchObject({ status: 400, code: 'invalid_grant' })
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('redacts tokens from an error body', async () => {
      mockFetch.mockResolvedValueOnce(
        jsonResponse(500, { error: 'server_error', access_token: 'leaked', id_token: 'leaked' }),
      )

      const error = await failureOf(() =>
        oktaRequest({ operation: 'exchangeCode', method: 'POST', url: TOKEN_URL }),
      )

      expect((error as OktaApiError).body).toEqual({
        error: 'server_error',
        access_token: '[redacted]',
        id_token: '[redacted]',
      })
    })

    it('wraps a network failure as OktaNetworkError with the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await failureOf(() =>
        oktaRequest({ operation: 'getJwks', method: 'GET', url: `${ISSUER}/v1/keys` }),
      )

      expect(error).toMatchObject({
        status: undefined,
        message: 'Okta getJwks request failed before a response arrived',
      })
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-okta',
        operation: 'getJwks',
        error: { name: 'OktaNetworkError' },
      })
    })

    it('wraps a timeout as OktaTimeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))

      const error = await failureOf(() =>
        oktaRequest({ operation: 'exchangeCode', method: 'POST', url: TOKEN_URL }),
      )

      expect(error).toMatchObject({ message: 'Okta exchangeCode timed out after 10000 ms' })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'OktaTimeout' } }),
      )
    })
  })

  describe('redactTokens', () => {
    it('replaces every token field and leaves non-objects alone', () => {
      expect(
        redactTokens({
          access_token: 'a',
          id_token: 'b',
          refresh_token: 'c',
          device_secret: 'd',
          scope: 'openid',
        }),
      ).toEqual({
        access_token: '[redacted]',
        id_token: '[redacted]',
        refresh_token: '[redacted]',
        device_secret: '[redacted]',
        scope: 'openid',
      })
      expect(redactTokens('text')).toBe('text')
      expect(redactTokens(undefined)).toBeUndefined()
    })
  })
})
