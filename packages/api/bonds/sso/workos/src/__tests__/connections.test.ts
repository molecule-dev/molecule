/**
 * Tests for the WorkOS connection reads (`listConnections`, `getConnection`)
 * and the WorkOS → core normalization.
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
  getConnection,
  listConnections,
  toSsoConnection,
  toSsoConnectionState,
  toSsoConnectionType,
  WORKOS_MAX_PAGE_SIZE,
  WorkOSApiError,
} from '../index.js'
import {
  API_KEY,
  CLIENT_ID,
  failureOf,
  jsonResponse,
  listPage,
  mockFetch,
  onlyRequest,
  requestAt,
  workosConnection,
} from './helpers.js'

/**
 * Builds `count` distinct WorkOS connection objects.
 * @param count - How many.
 * @param prefix - The id prefix, so pages stay distinguishable.
 * @returns The connection objects.
 */
const connections = (count: number, prefix: string): Record<string, unknown>[] =>
  Array.from({ length: count }, (_unused, index) =>
    workosConnection({ id: `conn_${prefix}_${index}`, name: `${prefix} ${index}` }),
  )

describe('@molecule/api-sso-workos connections', () => {
  const originalEnv = process.env

  beforeEach(() => {
    vi.resetAllMocks()
    vi.stubGlobal('fetch', mockFetch)
    process.env = { ...originalEnv }
    process.env.WORKOS_API_KEY = API_KEY
    process.env.WORKOS_CLIENT_ID = CLIENT_ID
    delete process.env.WORKOS_BASE_URL
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    process.env = originalEnv
  })

  describe('listConnections', () => {
    it('GETs /connections with the Bearer API key, redirect: error and a full page size', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, listPage([workosConnection()])))

      const result = await listConnections()

      const { url, init, headers } = onlyRequest()
      expect(`${url.origin}${url.pathname}`).toBe('https://api.workos.com/connections')
      expect(Object.fromEntries(url.searchParams)).toEqual({ limit: String(WORKOS_MAX_PAGE_SIZE) })
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(init.body).toBeUndefined()
      expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
      expect(headers.get('accept')).toBe('application/json')
      expect(result).toEqual([
        {
          id: 'conn_01E4ZCR3C56J083X43JQXF3JK5',
          name: 'Foo Corp',
          connectionType: 'saml',
          state: 'active',
          organizationId: 'org_01EHWNCE74X7JSDV0X3SZ3KJNY',
          domains: ['foo-corp.com'],
        },
      ])
    })

    it('maps organizationId and domain onto organization_id and domain', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, listPage([])))

      await listConnections({ organizationId: 'org_1', domain: 'acme.com' })

      const { url } = onlyRequest()
      expect(Object.fromEntries(url.searchParams)).toEqual({
        limit: '100',
        organization_id: 'org_1',
        domain: 'acme.com',
      })
    })

    it('returns EVERY connection by following the after cursor when no limit is set', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(100, 'a'), 'conn_a_99')))
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(100, 'b'), 'conn_b_99')))
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(7, 'c'), null)))

      const result = await listConnections({ organizationId: 'org_1' })

      expect(result).toHaveLength(207)
      expect(mockFetch).toHaveBeenCalledTimes(3)
      expect(requestAt(0).url.searchParams.has('after')).toBe(false)
      expect(requestAt(1).url.searchParams.get('after')).toBe('conn_a_99')
      expect(requestAt(2).url.searchParams.get('after')).toBe('conn_b_99')
      for (const index of [0, 1, 2]) {
        expect(requestAt(index).url.searchParams.get('organization_id')).toBe('org_1')
        expect(requestAt(index).url.searchParams.get('limit')).toBe('100')
      }
      expect(result.at(-1)?.id).toBe('conn_c_6')
    })

    it('requests only the remaining count and stops once limit is reached', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(100, 'a'), 'conn_a_99')))
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(50, 'b'), 'conn_b_49')))

      const result = await listConnections({ limit: 150 })

      expect(result).toHaveLength(150)
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(requestAt(0).url.searchParams.get('limit')).toBe('100')
      expect(requestAt(1).url.searchParams.get('limit')).toBe('50')
    })

    it('sends a small limit as the page size and never returns more than it', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, listPage(connections(5, 'a'), 'conn_a_4')))

      const result = await listConnections({ limit: 3 })

      expect(onlyRequest().url.searchParams.get('limit')).toBe('3')
      expect(result.map((c) => c.id)).toEqual(['conn_a_0', 'conn_a_1', 'conn_a_2'])
    })

    it('stops on a repeated cursor instead of looping forever', async () => {
      mockFetch
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(1, 'a'), 'cursor-1')))
        .mockResolvedValueOnce(jsonResponse(200, listPage(connections(1, 'b'), 'cursor-1')))

      const result = await listConnections()

      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(result.map((c) => c.id)).toEqual(['conn_a_0', 'conn_b_0'])
    })

    it.each([[0], [-1], [1.5], [Number.NaN], [Number.POSITIVE_INFINITY]])(
      'rejects limit %s with a RangeError and makes no request',
      async (limit) => {
        const error = await failureOf(() => listConnections({ limit }))
        expect(error).toBeInstanceOf(RangeError)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('throws the tagged 503 config error when WORKOS_API_KEY is missing', async () => {
      delete process.env.WORKOS_API_KEY

      const error = await failureOf(() => listConnections())
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws and reports a 401 (wrong API key)', async () => {
      mockFetch.mockResolvedValue(jsonResponse(401, { message: 'Unauthorized' }))

      const error = await failureOf(() => listConnections())
      expect(error).toBeInstanceOf(WorkOSApiError)
      expect(error).toMatchObject({ status: 401, body: { message: 'Unauthorized' } })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'sso-workos',
        operation: 'listConnections',
        error: { name: 'WorkOSHttp401' },
      })
    })

    it.each([
      ['a body without data', { object: 'list' }],
      ['a connection without id', listPage([workosConnection({ id: '' })])],
    ])('throws WorkOSInvalidResponse for %s', async (_label, body) => {
      mockFetch.mockResolvedValue(jsonResponse(200, body))

      const error = await failureOf(() => listConnections())
      expect(error).toBeInstanceOf(WorkOSApiError)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'listConnections',
          error: { name: 'WorkOSInvalidResponse' },
        }),
      )
    })
  })

  describe('getConnection', () => {
    it('GETs /connections/{id} (URL-encoded) with the Bearer API key', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, workosConnection({ id: 'conn/1?x' })))

      const result = await getConnection('conn/1?x')

      const { url, init, headers } = onlyRequest()
      expect(url.toString()).toBe('https://api.workos.com/connections/conn%2F1%3Fx')
      expect(init.method).toBe('GET')
      expect(init.redirect).toBe('error')
      expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`)
      expect(result?.id).toBe('conn/1?x')
    })

    it('resolves null on 404 without reporting telemetry', async () => {
      mockFetch.mockResolvedValue(
        jsonResponse(404, { code: 'entity_not_found', message: 'Not found' }),
      )

      await expect(getConnection('conn_missing')).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws and reports any other non-2xx', async () => {
      mockFetch.mockResolvedValue(jsonResponse(500, { message: 'Internal error' }))

      const error = await failureOf(() => getConnection('conn_1'))
      expect(error).toMatchObject({ name: 'WorkOSApiError', status: 500 })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ operation: 'getConnection', error: { name: 'WorkOSHttp500' } }),
      )
    })

    it('throws WorkOSInvalidResponse for a 200 that is not a connection', async () => {
      mockFetch.mockResolvedValue(jsonResponse(200, { object: 'connection' }))

      const error = await failureOf(() => getConnection('conn_1'))
      expect(error).toMatchObject({ name: 'WorkOSApiError', status: 200 })
    })

    it.each([[''], ['  ']])(
      'throws a TypeError for the empty id %j without a request',
      async (id) => {
        const error = await failureOf(() => getConnection(id))
        expect(error).toBeInstanceOf(TypeError)
        expect(mockFetch).not.toHaveBeenCalled()
      },
    )

    it('honours WORKOS_BASE_URL', async () => {
      process.env.WORKOS_BASE_URL = 'http://127.0.0.1:9999/'
      mockFetch.mockResolvedValue(jsonResponse(200, workosConnection()))

      await getConnection('conn_1')
      expect(onlyRequest().url.toString()).toBe('http://127.0.0.1:9999/connections/conn_1')
    })
  })

  describe('normalization', () => {
    it.each([
      ['OktaSAML', 'saml'],
      ['GenericSAML', 'saml'],
      ['AzureSAML', 'saml'],
      ['ADFSSAML', 'saml'],
      ['ShibbolethGenericSAML', 'saml'],
      ['SimpleSamlPhpSAML', 'saml'],
      ['GenericOIDC', 'oidc'],
      ['OktaOIDC', 'oidc'],
      ['EntraIdOIDC', 'oidc'],
      ['AdpOidc', 'oidc'],
      ['LoginGovOidc', 'oidc'],
      ['GoogleOAuth', 'oidc'],
      ['MicrosoftOAuth', 'oidc'],
      ['MagicLink', 'oidc'],
      ['TestIdp', 'oidc'],
      ['Pending', 'oidc'],
      [undefined, 'oidc'],
    ])('maps connection_type %s to %s', (workosType, expected) => {
      expect(toSsoConnectionType(workosType)).toBe(expected)
    })

    it.each([
      ['active', 'active'],
      ['inactive', 'inactive'],
      ['draft', 'draft'],
      ['validating', 'validating'],
      ['requires_type', 'draft'],
      ['deleting', 'inactive'],
      ['something_new', 'inactive'],
      ['__proto__', 'inactive'],
      [undefined, 'inactive'],
    ])('maps state %s to %s (unknown is never usable)', (workosState, expected) => {
      expect(toSsoConnectionState(workosState)).toBe(expected)
    })

    it('flattens domain objects, keeps plain strings, drops junk and defaults a missing name', () => {
      expect(
        toSsoConnection({
          id: 'conn_1',
          connection_type: 'GenericOIDC',
          state: 'validating',
          organization_id: null,
          domains: [{ domain: 'a.com' }, 'b.com', { id: 'x' }, 42, ''],
        }),
      ).toEqual({
        id: 'conn_1',
        name: '',
        connectionType: 'oidc',
        state: 'validating',
        domains: ['a.com', 'b.com'],
      })
    })

    it('rejects a connection without an id', () => {
      expect(toSsoConnection({ name: 'x' })).toBeUndefined()
      expect(toSsoConnection(null)).toBeUndefined()
    })
  })
})
