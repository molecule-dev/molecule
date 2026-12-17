/**
 * Tests for the WorkOS SSO provider: authorization URL, code exchange,
 * configuration and the provider wiring.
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
import { getSecretDefinition } from '@molecule/api-secrets'
import * as sso from '@molecule/api-sso'

import * as barrel from '../index.js'
import {
  exchangeCode,
  getAuthorizationUrl,
  getConnection,
  listConnections,
  provider,
  ssoWorkOSSecretDefinitions,
  WORKOS_DEFAULT_BASE_URL,
  WORKOS_TIMEOUT_MS,
  WorkOSApiError,
} from '../index.js'
import {
  API_KEY,
  CLIENT_ID,
  failureOf,
  jsonResponse,
  mockFetch,
  onlyRequest,
  workosProfile,
} from './helpers.js'

const REDIRECT_URI = 'https://app.example.com/auth/sso/callback'

const start = {
  redirectUri: REDIRECT_URI,
  state: 'state-abc',
  organizationId: 'org_01EHWNCE74X7JSDV0X3SZ3KJNY',
}

/**
 * Builds WorkOS's `POST /sso/token` success body.
 * @param profile - Profile overrides.
 * @param extra - Top-level overrides.
 * @returns The 200 response.
 */
const tokenResponse = (
  profile: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): Response =>
  jsonResponse(200, {
    token_type: 'Bearer',
    access_token: '01DMEK0J53CVMC32CK5SE0KZ8Q',
    expires_in: 600,
    profile: workosProfile(profile),
    ...extra,
  })

describe('@molecule/api-sso-workos provider', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.WORKOS_API_KEY = API_KEY
    process.env.WORKOS_CLIENT_ID = CLIENT_ID
    delete process.env.WORKOS_BASE_URL
    delete process.env.WORKOS_WEBHOOK_SECRET
    unbond(sso.BOND_TYPE)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('secrets', () => {
    it('registers the four WorkOS secrets with the right required flags', () => {
      expect(ssoWorkOSSecretDefinitions.map((d) => [d.key, d.required])).toEqual([
        ['WORKOS_API_KEY', true],
        ['WORKOS_CLIENT_ID', true],
        ['WORKOS_WEBHOOK_SECRET', false],
        ['WORKOS_BASE_URL', false],
      ])
      for (const definition of ssoWorkOSSecretDefinitions) {
        expect(getSecretDefinition(definition.key)).toEqual(definition)
      }
    })

    it('patterns accept WorkOS key shapes and reject swapped values', () => {
      const pattern = (key: string): RegExp =>
        new RegExp(ssoWorkOSSecretDefinitions.find((d) => d.key === key)?.pattern ?? '(?!)')
      expect(pattern('WORKOS_API_KEY').test(API_KEY)).toBe(true)
      expect(pattern('WORKOS_API_KEY').test(CLIENT_ID)).toBe(false)
      expect(pattern('WORKOS_CLIENT_ID').test(CLIENT_ID)).toBe(true)
      expect(pattern('WORKOS_CLIENT_ID').test(API_KEY)).toBe(false)
    })
  })

  describe('getAuthorizationUrl', () => {
    it('builds /sso/authorize with client_id, redirect_uri, response_type=code and state', () => {
      const url = new URL(getAuthorizationUrl(start))

      expect(`${url.origin}${url.pathname}`).toBe('https://api.workos.com/sso/authorize')
      expect(WORKOS_DEFAULT_BASE_URL).toBe('https://api.workos.com')
      expect(Object.fromEntries(url.searchParams)).toEqual({
        client_id: CLIENT_ID,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        state: 'state-abc',
        organization: start.organizationId,
      })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('sends every routing selector and login_hint that is set', () => {
      const url = new URL(
        getAuthorizationUrl({
          ...start,
          connectionId: 'conn_123',
          domain: 'foo-corp.com',
          loginHint: 'todd@foo-corp.com',
        }),
      )

      expect(url.searchParams.get('organization')).toBe(start.organizationId)
      expect(url.searchParams.get('connection')).toBe('conn_123')
      expect(url.searchParams.get('domain')).toBe('foo-corp.com')
      expect(url.searchParams.get('login_hint')).toBe('todd@foo-corp.com')
    })

    it.each([
      ['organizationId', { organizationId: 'org_1' }, 'organization', 'org_1'],
      ['connectionId', { connectionId: 'conn_1' }, 'connection', 'conn_1'],
      ['domain', { domain: 'acme.com' }, 'domain', 'acme.com'],
    ])('accepts %s alone as the routing selector', (_label, selector, param, value) => {
      const url = new URL(
        getAuthorizationUrl({ redirectUri: REDIRECT_URI, state: 's', ...selector }),
      )
      expect(url.searchParams.get(param)).toBe(value)
      expect([...url.searchParams.keys()].sort()).toEqual(
        ['client_id', 'redirect_uri', 'response_type', 'state', param].sort(),
      )
    })

    it('URL-encodes values instead of letting them inject parameters', () => {
      const url = new URL(
        getAuthorizationUrl({
          ...start,
          state: 'a&b=c d',
          redirectUri: 'https://app.example.com/cb?next=/x&y=1',
        }),
      )
      expect(url.searchParams.get('state')).toBe('a&b=c d')
      expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/cb?next=/x&y=1')
      expect(url.searchParams.get('b')).toBeNull()
    })

    it('sends state verbatim (never trimmed) so the callback echoes exactly the stored value', () => {
      const url = new URL(getAuthorizationUrl({ ...start, state: '  padded-state ' }))
      expect(url.searchParams.get('state')).toBe('  padded-state ')
    })

    it('omits blank optional selectors and hints instead of sending empty params', () => {
      const url = new URL(
        getAuthorizationUrl({ ...start, connectionId: '  ', domain: '', loginHint: ' ' }),
      )
      expect(url.searchParams.has('connection')).toBe(false)
      expect(url.searchParams.has('domain')).toBe(false)
      expect(url.searchParams.has('login_hint')).toBe(false)
    })

    it('throws a TypeError naming the selectors when none is set', () => {
      expect(() => getAuthorizationUrl({ redirectUri: REDIRECT_URI, state: 's' })).toThrow(
        TypeError,
      )
      expect(() =>
        getAuthorizationUrl({ redirectUri: REDIRECT_URI, state: 's', organizationId: ' ' }),
      ).toThrow(/organizationId.*connectionId.*domain/)
    })

    it.each([[''], ['   ']])('throws a TypeError for the empty state %j', (state) => {
      expect(() => getAuthorizationUrl({ ...start, state })).toThrow(TypeError)
      expect(() => getAuthorizationUrl({ ...start, state })).toThrow(/non-empty `state`/)
    })

    it.each([
      ['a relative path', '/auth/sso/callback'],
      ['an empty string', ''],
      ['a non-http scheme', 'javascript:alert(1)'],
      ['garbage', 'not a url'],
    ])('throws a TypeError for redirectUri as %s', (_label, redirectUri) => {
      expect(() => getAuthorizationUrl({ ...start, redirectUri })).toThrow(TypeError)
      expect(() => getAuthorizationUrl({ ...start, redirectUri })).toThrow(/absolute http\(s\) URL/)
    })

    it('accepts an http localhost redirectUri for local development', () => {
      const url = new URL(
        getAuthorizationUrl({ ...start, redirectUri: 'http://localhost:3000/auth/sso/callback' }),
      )
      expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:3000/auth/sso/callback')
    })

    it('throws the tagged 503 config error naming WORKOS_CLIENT_ID when it is missing', async () => {
      delete process.env.WORKOS_CLIENT_ID

      const error = await failureOf(() => getAuthorizationUrl(start))
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect((error as Error).message).toMatch(/WORKOS_CLIENT_ID is not set/)
    })

    it('does not need WORKOS_API_KEY (the URL goes to the browser)', () => {
      delete process.env.WORKOS_API_KEY
      expect(() => getAuthorizationUrl(start)).not.toThrow()
      expect(getAuthorizationUrl(start)).not.toContain(API_KEY)
    })

    it('honours WORKOS_BASE_URL read at call time, trimming trailing slashes', () => {
      process.env.WORKOS_BASE_URL = 'https://workos-proxy.internal/prefix//'
      const url = new URL(getAuthorizationUrl(start))
      expect(`${url.origin}${url.pathname}`).toBe(
        'https://workos-proxy.internal/prefix/sso/authorize',
      )
    })

    it('rejects a WORKOS_BASE_URL that is not an absolute http(s) URL', () => {
      process.env.WORKOS_BASE_URL = 'api.workos.com'
      expect(() => getAuthorizationUrl(start)).toThrow(
        /WORKOS_BASE_URL must be an absolute http\(s\) URL/,
      )
      process.env.WORKOS_BASE_URL = 'ftp://api.workos.com'
      expect(() => getAuthorizationUrl(start)).toThrow(/WORKOS_BASE_URL/)
    })
  })

  describe('exchangeCode', () => {
    it('POSTs the form-encoded client credentials and code to /sso/token', async () => {
      mockFetch.mockResolvedValue(tokenResponse())

      await exchangeCode({ code: 'auth-code-1' })

      const { url, init, headers } = onlyRequest()
      expect(url.toString()).toBe('https://api.workos.com/sso/token')
      expect(init.method).toBe('POST')
      expect(init.redirect).toBe('error')
      expect(init.signal).toBeInstanceOf(AbortSignal)
      expect(headers.get('content-type')).toBe('application/x-www-form-urlencoded')
      expect(headers.get('accept')).toBe('application/json')
      expect(headers.has('authorization')).toBe(false)
      expect(Object.fromEntries(new URLSearchParams(String(init.body)))).toEqual({
        client_id: CLIENT_ID,
        client_secret: API_KEY,
        grant_type: 'authorization_code',
        code: 'auth-code-1',
      })
      expect(url.toString()).not.toContain(API_KEY)
    })

    it('ignores redirectUri (the WorkOS token endpoint does not take one)', async () => {
      mockFetch.mockResolvedValue(tokenResponse())

      await exchangeCode({ code: 'auth-code-1', redirectUri: REDIRECT_URI })

      const { init } = onlyRequest()
      expect(new URLSearchParams(String(init.body)).has('redirect_uri')).toBe(false)
    })

    it('normalizes the WorkOS profile and returns the access token', async () => {
      mockFetch.mockResolvedValue(tokenResponse())

      await expect(exchangeCode({ code: 'auth-code-1' })).resolves.toEqual({
        accessToken: '01DMEK0J53CVMC32CK5SE0KZ8Q',
        profile: {
          id: 'prof_01DMC79VCBZ0NY2099737PSVF1',
          idpId: '00u1a0ufowBJlzPlk357',
          email: 'todd@example.com',
          firstName: 'Todd',
          lastName: 'Rundgren',
          groups: ['Engineering', 'Admins'],
          connectionId: 'conn_01E4ZCR3C56J083X43JQXF3JK5',
          connectionType: 'saml',
          organizationId: 'org_01EHWNCE74X7JSDV0X3SZ3KJNY',
          rawAttributes: { department: 'Engineering', email: 'Todd@Example.com' },
        },
      })
    })

    it('leaves out null or missing optional fields instead of inventing them', async () => {
      mockFetch.mockResolvedValue(
        tokenResponse(
          {
            first_name: null,
            last_name: '',
            organization_id: null,
            groups: undefined,
            raw_attributes: undefined,
            idp_id: undefined,
            connection_type: 'GenericOIDC',
          },
          { access_token: undefined },
        ),
      )

      await expect(exchangeCode({ code: 'auth-code-1' })).resolves.toEqual({
        profile: {
          id: 'prof_01DMC79VCBZ0NY2099737PSVF1',
          idpId: '',
          email: 'todd@example.com',
          connectionId: 'conn_01E4ZCR3C56J083X43JQXF3JK5',
          connectionType: 'oidc',
        },
      })
    })

    it('works through the @molecule/api-sso accessors once bonded', async () => {
      mockFetch.mockResolvedValue(tokenResponse())
      sso.setProvider(provider)

      const result = await sso.exchangeCode({ code: 'auth-code-1' })
      expect(result.profile.organizationId).toBe('org_01EHWNCE74X7JSDV0X3SZ3KJNY')
      expect(new URL(sso.getAuthorizationUrl(start)).pathname).toBe('/sso/authorize')
    })

    it.each([[''], ['  ']])(
      'throws a TypeError for the empty code %j without a request',
      async (code) => {
        const error = await failureOf(() => exchangeCode({ code }))
        expect(error).toBeInstanceOf(TypeError)
        expect((error as Error).message).toMatch(/send the user back to the sign-in page/)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it.each([['WORKOS_API_KEY'], ['WORKOS_CLIENT_ID']])(
      'throws the tagged 503 config error when %s is missing, without a request',
      async (key) => {
        delete process.env[key]

        const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect((error as Error).message).toContain(`${key} is not set`)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws WorkOSApiError invalid_grant for a stale code without reporting telemetry', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(400, {
          error: 'invalid_grant',
          error_description: "The code 'auth-code-1' has expired or is invalid.",
        }),
      )

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect(error).toBeInstanceOf(WorkOSApiError)
      expect(error).toMatchObject({ status: 400, code: 'invalid_grant' })
      expect((error as Error).message).toBe('WorkOS exchangeCode failed: HTTP 400 (invalid_grant)')
      // The description quotes the code back: it stays in `body`, never in the message.
      expect((error as Error).message).not.toContain('auth-code-1')
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('reports invalid_client (wrong API key) to telemetry and throws', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(401, { error: 'invalid_client', error_description: 'Invalid client secret.' }),
      )

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect(error).toMatchObject({ name: 'WorkOSApiError', status: 401, code: 'invalid_client' })
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-workos',
        operation: 'exchangeCode',
        error: { name: 'WorkOSHttp401' },
        detail: 'invalid_client',
      })
    })

    it('keeps a non-JSON error body (truncated) and reports the status class', async () => {
      mockFetch.mockResolvedValue(new Response('<html>Bad Gateway</html>', { status: 502 }))

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect(error).toMatchObject({
        status: 502,
        code: undefined,
        body: '<html>Bad Gateway</html>',
      })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-workos',
        operation: 'exchangeCode',
        error: { name: 'WorkOSHttp502' },
      })
    })

    it('wraps a network failure in WorkOSApiError with the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValue(cause)

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect(error).toBeInstanceOf(WorkOSApiError)
      expect(error).toMatchObject({ status: undefined, cause })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'WorkOSNetworkError' } }),
      )
    })

    it('reports a timeout as WorkOSTimeout', async () => {
      mockFetch.mockRejectedValue(new DOMException('The operation timed out.', 'TimeoutError'))

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect((error as Error).message).toBe(
        `WorkOS exchangeCode timed out after ${WORKOS_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'WorkOSTimeout' } }),
      )
    })

    it.each([
      ['no profile', { access_token: 'tok' }],
      ['a profile without email', { profile: workosProfile({ email: '  ' }) }],
      ['a profile without id', { profile: workosProfile({ id: undefined }) }],
      ['a profile without connection_id', { profile: workosProfile({ connection_id: null }) }],
      ['an array', []],
    ])('throws WorkOSInvalidResponse for a 200 with %s', async (_label, body) => {
      mockFetch.mockResolvedValue(jsonResponse(200, body))

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect(error).toBeInstanceOf(WorkOSApiError)
      // The body as it crossed the wire (JSON drops `undefined` members).
      expect(error).toMatchObject({ status: 200, body: JSON.parse(JSON.stringify(body)) })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'exchangeCode',
          error: { name: 'WorkOSInvalidResponse' },
        }),
      )
    })
  })

  describe('a 2xx that is not JSON', () => {
    it('throws WorkOSInvalidResponse keeping the start of the raw body for diagnosis', async () => {
      mockFetch.mockResolvedValue(new Response(`<html>${'x'.repeat(600)}</html>`, { status: 200 }))

      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))
      expect(error).toBeInstanceOf(WorkOSApiError)
      expect(error).toMatchObject({ status: 200 })
      const body = (error as WorkOSApiError).body
      expect(typeof body).toBe('string')
      expect(body as string).toHaveLength(500)
      expect((body as string).startsWith('<html>')).toBe(true)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'WorkOSInvalidResponse' } }),
      )
    })
  })

  describe('WorkOSApiError', () => {
    it('is NOT tagged with statusCode / errorKey (middleware must answer a generic 500)', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(404, { code: 'entity_not_found', message: 'Not found' }),
      )
      const error = await failureOf(() => exchangeCode({ code: 'auth-code-1' }))

      expect(error).toBeInstanceOf(WorkOSApiError)
      expect(error).not.toHaveProperty('statusCode')
      expect(error).not.toHaveProperty('errorKey')
      expect(error).toMatchObject({ status: 404, code: 'entity_not_found' })
    })
  })

  describe('provider wiring', () => {
    it('implements every SsoProvider method, including the optional ones', () => {
      expect(provider.getAuthorizationUrl).toBe(getAuthorizationUrl)
      expect(provider.exchangeCode).toBe(exchangeCode)
      expect(provider.listConnections).toBe(listConnections)
      expect(provider.getConnection).toBe(getConnection)
    })

    it('keeps the HTTP helpers out of the package barrel', () => {
      expect(barrel).not.toHaveProperty('workosRequest')
      expect(barrel).not.toHaveProperty('failure')
      expect(barrel).not.toHaveProperty('requireApiKey')
      expect(barrel.WorkOSApiError).toBe(WorkOSApiError)
      expect(typeof barrel.verifyWebhookSignature).toBe('function')
    })
  })
})
