/**
 * Tests for the configuration checks: JIRA_DOMAIN, JIRA_BASE_URL, auth, and
 * the tagged config-missing errors.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'

vi.mock('@molecule/api-analytics', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  trackBondFailure: vi.fn(),
}))

import { trackBondFailure } from '@molecule/api-analytics'

import {
  jiraAuthorization,
  resolveJiraBaseUrl,
  resolveJiraConfig,
  validateJiraDomain,
} from '../config.js'
import { jiraRequest } from '../index.js'
import {
  API_TOKEN,
  BASE,
  BASIC_AUTH,
  callAt,
  DOMAIN,
  EMAIL,
  jsonResponse,
  mockFetch,
  rejectionOf,
  respondWith,
  useJiraTestEnv,
} from './helpers.js'

describe('validateJiraDomain', () => {
  it.each([
    ['acme.atlassian.net', 'acme.atlassian.net'],
    ['  ACME.Atlassian.NET \n', 'acme.atlassian.net'],
    ['jira.acme-corp.co.uk', 'jira.acme-corp.co.uk'],
  ])('accepts the bare hostname %j', (value, expected) => {
    expect(validateJiraDomain(value)).toBe(expected)
  })

  it.each([
    ['https://acme.atlassian.net', /without a scheme such as https:\/\//],
    ['http://acme.atlassian.net', /without a scheme/],
    ['HTTPS://acme.atlassian.net/', /without a scheme/],
    ['user@acme.atlassian.net', /without credentials/],
    ['user:pass@acme.atlassian.net', /without credentials/],
    ['acme.atlassian.net/jira', /without a path/],
    ['acme.atlassian.net/', /without a path/],
    ['acme.atlassian.net?x=1', /without a path, query or fragment/],
    ['acme.atlassian.net#frag', /without a path, query or fragment/],
    ['acme.atlassian.net\\evil.com', /without a path/],
    ['acme.atlassian.net:8443', /without a port/],
    ['localhost', /not a valid hostname/],
    ['acme..atlassian.net', /not a valid hostname/],
    ['-acme.atlassian.net', /not a valid hostname/],
    ['acme atlassian.net', /not a valid hostname/],
    ['acme.atlassian.net.evil.com\u0000', /not a valid hostname/],
    [`${'a'.repeat(64)}.atlassian.net`, /not a valid hostname/],
  ])('rejects %j', (value, message) => {
    expect(() => validateJiraDomain(value)).toThrow(message)
  })
})

describe('resolveJiraBaseUrl', () => {
  useJiraTestEnv()

  it('defaults to https://<JIRA_DOMAIN>/rest/api/3', () => {
    expect(resolveJiraBaseUrl(DOMAIN)).toBe(BASE)
  })

  it('uses JIRA_BASE_URL, trimming trailing slashes', () => {
    process.env.JIRA_BASE_URL = ' https://api.atlassian.com/ex/jira/abc/rest/api/3// '
    expect(resolveJiraBaseUrl(DOMAIN)).toBe('https://api.atlassian.com/ex/jira/abc/rest/api/3')
  })

  it('allows plain http only on localhost', () => {
    for (const url of [
      'http://localhost:4010/rest/api/3',
      'http://127.0.0.1:4010',
      'http://[::1]:1',
    ]) {
      process.env.JIRA_BASE_URL = url
      expect(resolveJiraBaseUrl(DOMAIN)).toBe(url)
    }
    process.env.JIRA_BASE_URL = 'http://proxy.example.com/rest/api/3'
    expect(() => resolveJiraBaseUrl(DOMAIN)).toThrow(/JIRA_BASE_URL must use https/)
  })

  it.each([
    ['acme.atlassian.net/rest/api/3', /must be the full REST API base URL/],
    ['ftp://acme.atlassian.net', /must use https/],
    ['https://' + 'user:pw' + '@acme.atlassian.net/rest/api/3', /must not carry credentials/],
    ['https://acme.atlassian.net/rest/api/3?x=1', /must not carry a query or a fragment/],
    ['https://acme.atlassian.net/rest/api/3?', /must not carry a query or a fragment/],
    ['https://acme.atlassian.net/rest/api/3#x', /must not carry a query or a fragment/],
  ])('rejects JIRA_BASE_URL %j', (url, message) => {
    process.env.JIRA_BASE_URL = url
    expect(() => resolveJiraBaseUrl(DOMAIN)).toThrow(message)
  })
})

describe('jiraAuthorization', () => {
  useJiraTestEnv()

  it('sends an API token with the email as HTTP Basic auth', () => {
    expect(jiraAuthorization(API_TOKEN, EMAIL)).toBe(BASIC_AUTH)
    expect(jiraAuthorization(`  ${API_TOKEN}\n`, `  ${EMAIL} `)).toBe(BASIC_AUTH)
  })

  it('sends "Bearer <token>" as a Bearer token without needing the email', () => {
    expect(jiraAuthorization('Bearer oauth-access-token', undefined)).toBe(
      'Bearer oauth-access-token',
    )
    expect(jiraAuthorization('  bearer   eyJhbGciOi.payload.sig  ', '')).toBe(
      'Bearer eyJhbGciOi.payload.sig',
    )
  })

  it('rejects a token with inner whitespace or an empty Bearer', () => {
    expect(() => jiraAuthorization('abc def', EMAIL)).toThrow(/single token/)
    expect(() => jiraAuthorization('Bearer ', EMAIL)).toThrow(/single token/)
  })

  it('throws a tagged config-missing error naming JIRA_EMAIL when Basic auth has no email', () => {
    for (const email of [undefined, '', '   ']) {
      let error: unknown
      try {
        jiraAuthorization(API_TOKEN, email)
      } catch (caught) {
        error = caught
      }
      expect((error as Error).message).toMatch(/JIRA_EMAIL is not set/)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    }
  })

  it('rejects an email with a colon or spaces, or without an @', () => {
    for (const email of ['bot:x@acme.com', 'bot @acme.com', 'bot']) {
      expect(() => jiraAuthorization(API_TOKEN, email)).toThrow(/JIRA_EMAIL must be the email/)
    }
  })
})

describe('resolveJiraConfig and lazy reads', () => {
  useJiraTestEnv()

  it('resolves the base URL, site URL and auth header', () => {
    expect(resolveJiraConfig()).toEqual({
      baseUrl: BASE,
      siteUrl: `https://${DOMAIN}`,
      authorization: BASIC_AUTH,
    })
  })

  it.each(['JIRA_DOMAIN', 'JIRA_API_TOKEN', 'JIRA_EMAIL'])(
    'throws a tagged config-missing error naming %s without calling Jira',
    async (key) => {
      delete process.env[key]
      const missing = await rejectionOf(() => jiraRequest({ operation: 'op', path: '/myself' }))
      process.env[key] = '   '
      const blank = await rejectionOf(() => jiraRequest({ operation: 'op', path: '/myself' }))

      for (const error of [missing, blank]) {
        expect((error as Error).message).toMatch(new RegExp(`${key} is not set`))
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      }
      expect(mockFetch).not.toHaveBeenCalled()
      expect(trackBondFailure).not.toHaveBeenCalled()
    },
  )

  it('refuses a malformed JIRA_DOMAIN before any request, even with JIRA_BASE_URL set', async () => {
    process.env.JIRA_DOMAIN = 'https://evil.example.com/'
    process.env.JIRA_BASE_URL = 'https://proxy.example.com/rest/api/3'

    await expect(jiraRequest({ operation: 'op', path: '/myself' })).rejects.toThrow(
      /JIRA_DOMAIN must be the site hostname only/,
    )
    expect(mockFetch).not.toHaveBeenCalled()
  })

  it('reads the environment on every call, never at import time', async () => {
    respondWith(jsonResponse(200, {}), jsonResponse(200, {}))
    process.env.JIRA_DOMAIN = 'other.atlassian.net'
    process.env.JIRA_API_TOKEN = 'Bearer later-token'
    await jiraRequest({ operation: 'op', path: '/myself' })
    process.env.JIRA_BASE_URL = 'https://proxy.example.com/jira/rest/api/3/'
    await jiraRequest({ operation: 'op', path: '/myself' })

    expect(callAt(0).url).toBe('https://other.atlassian.net/rest/api/3/myself')
    expect(callAt(0).headers.get('authorization')).toBe('Bearer later-token')
    expect(callAt(1).url).toBe('https://proxy.example.com/jira/rest/api/3/myself')
  })
})
