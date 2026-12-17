/**
 * Tests for the Jira REST client: request shape, paths, error handling,
 * telemetry and the not-found path.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import { JIRA_API_PATH, JIRA_TIMEOUT_MS, JiraApiError, jiraRequest } from '../index.js'
import {
  API_TOKEN,
  BASE,
  BASIC_AUTH,
  callAt,
  emptyResponse,
  errorResponse,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  useJiraTestEnv,
} from './helpers.js'

describe('jiraRequest', () => {
  useJiraTestEnv()

  describe('request', () => {
    it('GETs the path under the v3 base with Basic auth, refusing redirects, with a timeout', async () => {
      respondWith(jsonResponse(200, { accountId: 'x' }))

      await expect(jiraRequest({ operation: 'probe', path: '/myself' })).resolves.toEqual({
        accountId: 'x',
      })

      const call = callAt(0)
      expect(JIRA_API_PATH).toBe('/rest/api/3')
      expect(call.url).toBe(`${BASE}/myself`)
      expect(call.method).toBe('GET')
      expect(call.headers.get('authorization')).toBe(BASIC_AUTH)
      expect(call.headers.get('accept')).toBe('application/json')
      expect(call.headers.has('content-type')).toBe(false)
      expect(call.init.body).toBeUndefined()
      expect(call.init.redirect).toBe('error')
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
    })

    it('sends a JSON body with its content type, and encodes query values', async () => {
      respondWith(jsonResponse(201, { id: '1' }))

      await jiraRequest({
        operation: 'probe',
        method: 'POST',
        path: '/issue',
        query: { fields: 'summary,status', expand: undefined, notifyUsers: false, n: 2 },
        body: { fields: { summary: 'a "quoted" & <tagged> title' } },
      })

      const call = callAt(0)
      expect(call.method).toBe('POST')
      expect(call.headers.get('content-type')).toBe('application/json')
      expect(call.body).toEqual({ fields: { summary: 'a "quoted" & <tagged> title' } })
      expect(call.url).toBe(`${BASE}/issue?fields=summary%2Cstatus&notifyUsers=false&n=2`)
    })

    it('resolves undefined for an empty body (HTTP 204)', async () => {
      respondWith(emptyResponse(204), new Response('  ', { status: 200 }))

      await expect(
        jiraRequest({ operation: 'op', method: 'PUT', path: '/issue/1', body: {} }),
      ).resolves.toBeUndefined()
      await expect(jiraRequest({ operation: 'op', path: '/x' })).resolves.toBeUndefined()
    })

    it.each([
      'issue/1',
      '/issue/../../admin',
      '/issue/./1',
      '/issue/1?fields=x',
      '/issue/1#x',
      '/issue/ENG 1',
      'https://evil.example.com/x',
      '//evil.example.com/x',
      '/issue//1',
      '/issue/',
      '/issue/%2e%2e/%2E%2E/admin',
      '/issue/.%2e/admin',
      '/issue/%zz',
    ])('refuses the unsafe path %j before any request', async (path) => {
      await expect(jiraRequest({ operation: 'op', path })).rejects.toThrow(TypeError)
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('accepts percent-encoded segments that are ordinary names', async () => {
      respondWith(jsonResponse(200, {}))

      await jiraRequest({ operation: 'op', path: `/issue/${encodeURIComponent('A B/C')}` })

      expect(callAt(0).url).toBe(`${BASE}/issue/A%20B%2FC`)
    })

    it('never puts the token anywhere but the Authorization header', async () => {
      respondWith(jsonResponse(200, {}))

      await jiraRequest({ operation: 'op', path: '/myself' })

      const call = callAt(0)
      expect(call.url).not.toContain(API_TOKEN)
      expect(JSON.stringify(call.init.body ?? '')).not.toContain(API_TOKEN)
    })
  })

  describe('HTTP errors', () => {
    it('throws JiraApiError with Jira’s errorMessages and field errors', async () => {
      respondWith(
        errorResponse(400, ['Field errors follow.'], {
          summary: 'You must specify a summary of the issue.',
          priority: 'Specify the Priority (name) in the string format',
        }),
      )

      const error = await rejectionOf(() =>
        jiraRequest({ operation: 'createIssue', method: 'POST', path: '/issue', body: {} }),
      )

      expect(error).toBeInstanceOf(JiraApiError)
      expect(error).toMatchObject({
        name: 'JiraApiError',
        operation: 'createIssue',
        status: 400,
        errorMessages: ['Field errors follow.'],
        fieldErrors: {
          summary: 'You must specify a summary of the issue.',
          priority: 'Specify the Priority (name) in the string format',
        },
        issueId: undefined,
      })
      expect((error as Error).message).toBe(
        'Jira API error 400 during createIssue: Field errors follow.; summary: You must ' +
          'specify a summary of the issue.; priority: Specify the Priority (name) in the string format',
      )
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'project-management-jira',
        operation: 'createIssue',
        error: { name: 'JiraHttp400' },
        detail: 'http 400',
      })
    })

    it('is deliberately NOT tagged with statusCode / errorKey', async () => {
      respondWith(errorResponse(401, ['Client must be authenticated to access this resource.']))

      const error = await rejectionOf(() => jiraRequest({ operation: 'listTeams', path: '/x' }))

      expect(error).toBeInstanceOf(JiraApiError)
      expect(error).toMatchObject({ status: 401 })
      expect(Object.keys(error as object)).not.toContain('statusCode')
      expect(Object.keys(error as object)).not.toContain('errorKey')
      expect((error as Record<string, unknown>).statusCode).toBeUndefined()
    })

    it('exposes Retry-After on a rate limit', async () => {
      respondWith(errorResponse(429, ['Rate limit exceeded.'], {}, { 'Retry-After': '30' }))

      const error = await rejectionOf(() => jiraRequest({ operation: 'listIssues', path: '/x' }))

      expect(error).toMatchObject({ status: 429, retryAfterSeconds: 30 })
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'JiraHttp429' } }),
      )
    })

    it('ignores an unreadable Retry-After and keeps a non-JSON body excerpt', async () => {
      respondWith(
        new Response('<html>Bad gateway</html>', {
          status: 502,
          headers: { 'Retry-After': 'soon' },
        }),
      )

      const error = await rejectionOf(() => jiraRequest({ operation: 'listTeams', path: '/x' }))

      expect(error).toMatchObject({
        status: 502,
        retryAfterSeconds: undefined,
        body: '<html>Bad gateway</html>',
        errorMessages: [],
        fieldErrors: {},
      })
      expect((error as Error).message).toBe('Jira API error 502 during listTeams')
    })

    it('throws on 404 unless allowNotFound is set', async () => {
      respondWith(errorResponse(404, ['Issue does not exist']), errorResponse(404, ['gone']))

      await expect(
        jiraRequest({ operation: 'updateIssue', path: '/issue/1' }),
      ).rejects.toMatchObject({
        status: 404,
        message: expect.stringMatching(/Issue does not exist/),
      })
      await expect(
        jiraRequest({ operation: 'getIssue', path: '/issue/1', allowNotFound: true }),
      ).resolves.toBeNull()
      expect(trackBondFailure).toHaveBeenCalledTimes(1)
    })

    it('skips malformed error entries', async () => {
      respondWith(jsonResponse(400, { errorMessages: ['ok', 3, ''], errors: { a: 'x', b: 2 } }))

      const error = await rejectionOf(() => jiraRequest({ operation: 'op', path: '/x' }))

      expect(error).toMatchObject({ errorMessages: ['ok'], fieldErrors: { a: 'x' } })
    })
  })

  describe('transport failures and unreadable bodies', () => {
    it('throws JiraNetworkError when no response arrives, keeping the cause', async () => {
      const cause = new TypeError('fetch failed')
      mockFetch.mockRejectedValueOnce(cause)

      const error = await rejectionOf(() => jiraRequest({ operation: 'getIssue', path: '/x' }))

      expect(error).toMatchObject({ status: undefined, operation: 'getIssue' })
      expect((error as Error).cause).toBe(cause)
      expect(trackBondFailure).toHaveBeenCalledWith({
        bond: 'project-management-jira',
        operation: 'getIssue',
        error: { name: 'JiraNetworkError' },
      })
    })

    it('throws JiraTimeout when the call is aborted by the timeout', async () => {
      mockFetch.mockRejectedValueOnce(new DOMException('timed out', 'TimeoutError'))

      const error = await rejectionOf(() => jiraRequest({ operation: 'getIssue', path: '/x' }))

      expect((error as Error).message).toBe(`Jira getIssue timed out after ${JIRA_TIMEOUT_MS} ms`)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'JiraTimeout' } }),
      )
    })

    it('throws for a 2xx body that is not JSON', async () => {
      respondWith(new Response('<html>login</html>', { status: 200 }))

      const error = await rejectionOf(() => jiraRequest({ operation: 'op', path: '/x' }))

      expect(error).toBeInstanceOf(JiraApiError)
      expect((error as Error).message).toMatch(/body that is not JSON/)
      expect(trackBondFailure).toHaveBeenCalledWith(
        expect.objectContaining({ error: { name: 'JiraInvalidResponse' } }),
      )
    })

    it('never reports the token or the request body to telemetry', async () => {
      respondWith(errorResponse(400, ['bad']))

      await rejectionOf(() =>
        jiraRequest({
          operation: 'op',
          method: 'POST',
          path: '/issue',
          body: { fields: { summary: 'secret-title-text' } },
        }),
      )

      const reported = JSON.stringify(vi.mocked(trackBondFailure).mock.calls)
      expect(reported).not.toContain(API_TOKEN)
      expect(reported).not.toContain('secret-title-text')
    })
  })
})
