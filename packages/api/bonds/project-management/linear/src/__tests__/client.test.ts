/**
 * Tests for the Linear GraphQL client: auth, endpoint, GraphQL error
 * handling, telemetry and the not-found path.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { isNotFoundError, linearAuthorization } from '../client.js'
import {
  LINEAR_DEFAULT_BASE_URL,
  LINEAR_TIMEOUT_MS,
  LinearApiError,
  linearRequest,
} from '../index.js'
import {
  API_KEY,
  callAt,
  dataResponse,
  errorsResponse,
  gqlError,
  jsonResponse,
  mockFetch,
  notFoundError,
  rejectionOf,
  respondWith,
  useLinearTestEnv,
} from './helpers.js'

const QUERY = 'query Probe($id: String!) { issue(id: $id) { id } }'

describe('linearRequest', () => {
  useLinearTestEnv()

  describe('request', () => {
    it('POSTs the static document and variables as JSON, refusing redirects, with a timeout', async () => {
      respondWith(dataResponse({ issue: { id: 'x' } }))

      await expect(
        linearRequest({ operation: 'getIssue', query: QUERY, variables: { id: 'ENG-1' } }),
      ).resolves.toEqual({ issue: { id: 'x' } })

      const call = callAt(0)
      expect(call.url).toBe(LINEAR_DEFAULT_BASE_URL)
      expect(LINEAR_DEFAULT_BASE_URL).toBe('https://api.linear.app/graphql')
      expect(call.method).toBe('POST')
      expect(call.query).toBe(QUERY)
      expect(call.variables).toEqual({ id: 'ENG-1' })
      expect(call.headers.get('content-type')).toBe('application/json')
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends an empty variables object when none are given', async () => {
      respondWith(dataResponse({ viewer: { id: 'u' } }))

      await linearRequest({ operation: 'probe', query: 'query { viewer { id } }' })

      expect(callAt(0).variables).toEqual({})
    })

    it('reads LINEAR_BASE_URL on every call and trims a trailing slash', async () => {
      respondWith(dataResponse({}), dataResponse({}))
      process.env.LINEAR_BASE_URL = 'https://proxy.example.com/linear/graphql/'

      await linearRequest({ operation: 'op', query: QUERY })
      delete process.env.LINEAR_BASE_URL
      await linearRequest({ operation: 'op', query: QUERY })

      expect(callAt(0).url).toBe('https://proxy.example.com/linear/graphql')
      expect(callAt(1).url).toBe(LINEAR_DEFAULT_BASE_URL)
    })

    it('allows a plain-http endpoint only on localhost', async () => {
      respondWith(dataResponse({}), dataResponse({}))
      process.env.LINEAR_BASE_URL = 'http://localhost:4010/graphql'
      await linearRequest({ operation: 'op', query: QUERY })
      process.env.LINEAR_BASE_URL = 'http://127.0.0.1:4010/graphql'
      await linearRequest({ operation: 'op', query: QUERY })

      process.env.LINEAR_BASE_URL = 'http://proxy.example.com/graphql'
      await expect(linearRequest({ operation: 'op', query: QUERY })).rejects.toThrow(
        /LINEAR_BASE_URL must use https/,
      )
      process.env.LINEAR_BASE_URL = 'api.linear.app/graphql'
      await expect(linearRequest({ operation: 'op', query: QUERY })).rejects.toThrow(
        /LINEAR_BASE_URL must be the full GraphQL endpoint URL/,
      )
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })
  })

  describe('authorization', () => {
    it('sends a personal API key as-is (no Bearer prefix)', async () => {
      respondWith(dataResponse({}))

      await linearRequest({ operation: 'op', query: QUERY })

      expect(callAt(0).headers.get('authorization')).toBe(API_KEY)
    })

    it('sends an OAuth access token as a Bearer token', async () => {
      respondWith(dataResponse({}), dataResponse({}), dataResponse({}))
      process.env.LINEAR_API_KEY = 'lin_oauth_abc123'
      await linearRequest({ operation: 'op', query: QUERY })
      process.env.LINEAR_API_KEY = 'Bearer some-oauth-token'
      await linearRequest({ operation: 'op', query: QUERY })
      process.env.LINEAR_API_KEY = '  bearer   lin_oauth_xyz  '
      await linearRequest({ operation: 'op', query: QUERY })

      expect(callAt(0).headers.get('authorization')).toBe('Bearer lin_oauth_abc123')
      expect(callAt(1).headers.get('authorization')).toBe('Bearer some-oauth-token')
      expect(callAt(2).headers.get('authorization')).toBe('Bearer lin_oauth_xyz')
    })

    it('linearAuthorization trims a pasted key and rejects one with inner whitespace', () => {
      expect(linearAuthorization(`  ${API_KEY}\n`)).toBe(API_KEY)
      expect(() => linearAuthorization('lin_api_abc def')).toThrow(/single token/)
      expect(() => linearAuthorization('Bearer ')).toThrow(/single token/)
    })

    it('reads LINEAR_API_KEY on every call, never at import time', async () => {
      respondWith(dataResponse({}))
      process.env.LINEAR_API_KEY = 'lin_api_resolved_later'

      await linearRequest({ operation: 'op', query: QUERY })

      expect(callAt(0).headers.get('authorization')).toBe('lin_api_resolved_later')
    })

    it('throws a tagged config-missing error naming LINEAR_API_KEY without calling Linear', async () => {
      delete process.env.LINEAR_API_KEY
      const missing = await rejectionOf(() => linearRequest({ operation: 'op', query: QUERY }))
      process.env.LINEAR_API_KEY = '   '
      const blank = await rejectionOf(() => linearRequest({ operation: 'op', query: QUERY }))

      for (const error of [missing, blank]) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toMatch(/LINEAR_API_KEY is not set/)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      }
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })
  })

  describe('GraphQL errors', () => {
    it('throws LinearApiError for an errors array on HTTP 200, even with partial data', async () => {
      respondWith(
        errorsResponse(
          200,
          [
            gqlError(
              'Argument Validation Error',
              {
                type: 'invalid input',
                code: 'INPUT_ERROR',
                statusCode: 400,
                userError: true,
                userPresentableMessage: 'Title is too long.',
              },
              ['issueCreate'],
            ),
          ],
          { issueCreate: { success: true } },
        ),
      )

      const error = await rejectionOf(() =>
        linearRequest({ operation: 'createIssue', query: QUERY }),
      )

      expect(error).toBeInstanceOf(LinearApiError)
      expect(error).toMatchObject({
        name: 'LinearApiError',
        operation: 'createIssue',
        status: 200,
        code: 'INPUT_ERROR',
        type: 'invalid input',
        errors: [
          {
            message: 'Argument Validation Error',
            code: 'INPUT_ERROR',
            type: 'invalid input',
            userPresentableMessage: 'Title is too long.',
            path: ['issueCreate'],
          },
        ],
      })
      expect((error as Error).message).toBe(
        'Linear API error INPUT_ERROR during createIssue: Title is too long.',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'project-management-linear',
        operation: 'createIssue',
        error: { name: 'LinearGraphQL_INPUT_ERROR' },
        detail: 'http 200',
      })
    })

    it("never copies Linear's extensions.statusCode onto the error (no statusCode / errorKey tag)", async () => {
      respondWith(
        errorsResponse(401, [
          gqlError('Authentication required, not authenticated', {
            type: 'authentication error',
            code: 'AUTHENTICATION_ERROR',
            statusCode: 401,
            userError: true,
            userPresentableMessage: 'You need to authenticate to access this operation.',
            http: { status: 401 },
          }),
        ]),
      )

      const error = await rejectionOf(() => linearRequest({ operation: 'listTeams', query: QUERY }))

      expect(error).toBeInstanceOf(LinearApiError)
      expect(error).toMatchObject({ status: 401, code: 'AUTHENTICATION_ERROR' })
      expect(Object.keys(error as object)).not.toContain('statusCode')
      expect(Object.keys(error as object)).not.toContain('errorKey')
      expect((error as Record<string, unknown>).statusCode).toBeUndefined()
      expect(JSON.stringify((error as LinearApiError).errors)).not.toContain('statusCode')
    })

    it('reports a GraphQL validation failure (HTTP 400) by its code', async () => {
      respondWith(
        errorsResponse(400, [
          gqlError('Cannot query field "nope" on type "Issue".', {
            code: 'GRAPHQL_VALIDATION_FAILED',
            type: 'graphql error',
            userError: true,
          }),
        ]),
      )

      const error = await rejectionOf(() => linearRequest({ operation: 'getIssue', query: QUERY }))

      expect(error).toMatchObject({ status: 400, code: 'GRAPHQL_VALIDATION_FAILED' })
      expect((error as Error).message).toMatch(/Cannot query field "nope"/)
    })

    it('exposes Retry-After on a rate limit and counts extra errors in the message', async () => {
      respondWith(
        errorsResponse(
          429,
          [
            gqlError('Rate limit exceeded', { code: 'RATELIMITED', type: 'ratelimited' }),
            gqlError('second'),
          ],
          null,
          { 'Retry-After': '30' },
        ),
      )

      const error = await rejectionOf(() =>
        linearRequest({ operation: 'listIssues', query: QUERY }),
      )

      expect(error).toMatchObject({
        status: 429,
        code: 'RATELIMITED',
        type: 'ratelimited',
        retryAfterSeconds: 30,
      })
      expect((error as LinearApiError).errors).toHaveLength(2)
      expect((error as Error).message).toMatch(/Rate limit exceeded \(\+1 more\)$/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'LinearGraphQL_RATELIMITED' } }),
      )
    })

    it('reads an error without extensions as code UNKNOWN', async () => {
      respondWith(errorsResponse(200, [{ message: 'boom' }, 'not-an-object']))

      const error = await rejectionOf(() => linearRequest({ operation: 'op', query: QUERY }))

      expect(error).toMatchObject({ code: undefined, type: undefined })
      expect((error as LinearApiError).errors).toEqual([
        { message: 'boom' },
        { message: 'Unknown GraphQL error' },
      ])
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'LinearGraphQL_UNKNOWN' } }),
      )
    })

    it('treats a malformed or empty errors field as an invalid response', async () => {
      respondWith(jsonResponse(200, { errors: [], data: {} }), jsonResponse(200, { errors: 'x' }))

      for (let i = 0; i < 2; i += 1) {
        const error = await rejectionOf(() => linearRequest({ operation: 'op', query: QUERY }))
        expect(error).toBeInstanceOf(LinearApiError)
        expect((error as Error).message).toMatch(/malformed errors field/)
      }
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'LinearInvalidResponse' } }),
      )
    })
  })

  describe('not found', () => {
    it('resolves null when allowNotFound is set and every error is a not-found error', async () => {
      respondWith(errorsResponse(200, [notFoundError('issue')]))

      await expect(
        linearRequest({ operation: 'getIssue', query: QUERY, allowNotFound: true }),
      ).resolves.toBeNull()
      expect(trackBondFailure).not.toHaveBeenCalled()
    })

    it('throws a not-found error when allowNotFound is not set', async () => {
      respondWith(errorsResponse(200, [notFoundError('issueUpdate')]))

      const error = await rejectionOf(() =>
        linearRequest({ operation: 'updateIssue', query: QUERY }),
      )

      expect(error).toBeInstanceOf(LinearApiError)
      expect((error as Error).message).toMatch(/Could not find referenced Issue/)
    })

    it('still throws when a not-found error comes with any other error', async () => {
      respondWith(
        errorsResponse(200, [
          notFoundError('issue'),
          gqlError('Forbidden', { code: 'FORBIDDEN', type: 'forbidden' }),
        ]),
      )

      await expect(
        linearRequest({ operation: 'getIssue', query: QUERY, allowNotFound: true }),
      ).rejects.toBeInstanceOf(LinearApiError)
    })

    it('isNotFoundError recognizes the message, the presentable message and the code', () => {
      expect(isNotFoundError({ message: 'Entity not found: Issue' })).toBe(true)
      expect(
        isNotFoundError({
          message: 'x',
          userPresentableMessage: 'Could not find referenced Issue.',
        }),
      ).toBe(true)
      expect(isNotFoundError({ message: 'x', code: 'ENTITY_NOT_FOUND' })).toBe(true)
      expect(isNotFoundError({ message: 'Rate limit exceeded', code: 'RATELIMITED' })).toBe(false)
      expect(isNotFoundError({ message: 'The entity not found here' })).toBe(false)
    })
  })

  describe('HTTP and transport failures', () => {
    it('throws LinearHttp<status> for a non-2xx response without GraphQL errors', async () => {
      respondWith(new Response('<html>Bad gateway</html>', { status: 502 }))

      const error = await rejectionOf(() => linearRequest({ operation: 'listTeams', query: QUERY }))

      expect(error).toBeInstanceOf(LinearApiError)
      expect(error).toMatchObject({ status: 502, body: '<html>Bad gateway</html>', errors: [] })
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'project-management-linear',
        operation: 'listTeams',
        error: { name: 'LinearHttp502' },
        detail: 'http 502',
      })
    })

    it('throws for a 200 whose body has no data object', async () => {
      respondWith(new Response('not json', { status: 200 }), jsonResponse(200, { data: null }))

      for (let i = 0; i < 2; i += 1) {
        const error = await rejectionOf(() => linearRequest({ operation: 'op', query: QUERY }))
        expect((error as Error).message).toMatch(/without a data object/)
      }
    })

    it('throws LinearNetworkError when no response arrives, keeping the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => linearRequest({ operation: 'getIssue', query: QUERY }))

      expect(error).toMatchObject({ status: undefined, operation: 'getIssue' })
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'project-management-linear',
        operation: 'getIssue',
        error: { name: 'LinearNetworkError' },
      })
    })

    it('throws LinearTimeout when the call is aborted by the timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))

      const error = await rejectionOf(() => linearRequest({ operation: 'getIssue', query: QUERY }))

      expect((error as Error).message).toBe(
        `Linear getIssue timed out after ${LINEAR_TIMEOUT_MS} ms`,
      )
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'LinearTimeout' } }),
      )
    })

    it('never reports the key or the variables to telemetry', async () => {
      respondWith(errorsResponse(200, [gqlError('bad', { code: 'INPUT_ERROR' })]))

      await rejectionOf(() =>
        linearRequest({ operation: 'op', query: QUERY, variables: { id: 'secret-title-text' } }),
      )

      const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
      expect(reported).not.toContain(API_KEY)
      expect(reported).not.toContain('secret-title-text')
    })
  })
})
