/**
 * Tests for the Confluence configuration: required settings, hostname and URL
 * validation, and the Basic auth header.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { getSecretDefinition } from '@molecule/api-secrets'

import {
  basicAuthorization,
  documentsConfluenceSecretDefinitions,
  resolveConfluenceConfig,
  validateConfluenceDomain,
} from '../index.js'

const EMAIL = 'docs-bot@acme.com'
const TOKEN = 'ATATT3x' + 'FfGF0-test_token=42'

/**
 * Runs a function and returns what it threw.
 * @param run - The function.
 * @returns The thrown value.
 */
const thrown = (run: () => unknown): unknown => {
  try {
    run()
  } catch (error) {
    return error
  }
  throw new Error('expected a throw')
}

beforeEach(() => {
  vi.stubEnv('CONFLUENCE_DOMAIN', 'acme.atlassian.net')
  vi.stubEnv('CONFLUENCE_EMAIL', EMAIL)
  vi.stubEnv('CONFLUENCE_API_TOKEN', TOKEN)
  vi.stubEnv('CONFLUENCE_SPACE_ID', undefined)
  vi.stubEnv('CONFLUENCE_BASE_URL', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('secret definitions', () => {
  it('registers every setting with the runtime registry', () => {
    expect(documentsConfluenceSecretDefinitions.map((definition) => definition.key)).toEqual([
      'CONFLUENCE_DOMAIN',
      'CONFLUENCE_EMAIL',
      'CONFLUENCE_API_TOKEN',
      'CONFLUENCE_SPACE_ID',
      'CONFLUENCE_BASE_URL',
    ])
    for (const key of ['CONFLUENCE_DOMAIN', 'CONFLUENCE_EMAIL', 'CONFLUENCE_API_TOKEN']) {
      expect(getSecretDefinition(key)?.required).toBe(true)
    }
    for (const key of ['CONFLUENCE_SPACE_ID', 'CONFLUENCE_BASE_URL']) {
      expect(getSecretDefinition(key)?.required).toBe(false)
    }
  })
})

describe('resolveConfluenceConfig', () => {
  it('builds the v2 and search bases, the site URL and the Basic auth header', () => {
    expect(resolveConfluenceConfig()).toEqual({
      baseUrl: 'https://acme.atlassian.net/wiki/api/v2',
      searchBaseUrl: 'https://acme.atlassian.net/wiki/rest/api',
      siteUrl: 'https://acme.atlassian.net/wiki',
      authorization: `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`,
    })
  })

  it('throws a tagged 503 naming each required setting when it is missing or blank', () => {
    const valid: Record<string, string> = {
      CONFLUENCE_DOMAIN: 'acme.atlassian.net',
      CONFLUENCE_EMAIL: EMAIL,
      CONFLUENCE_API_TOKEN: TOKEN,
    }
    for (const [key, good] of Object.entries(valid)) {
      for (const value of [undefined, '', '   ']) {
        vi.stubEnv(key, value)
        const error = thrown(resolveConfluenceConfig)
        expect(error).toBeInstanceOf(Error)
        expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
        expect(String(error)).toContain(`${key} is not set`)
      }
      vi.stubEnv(key, good)
    }
  })

  it('reads the settings on every call, never at import time', () => {
    vi.stubEnv('CONFLUENCE_API_TOKEN', 'rotated-token')
    expect(resolveConfluenceConfig().authorization).toBe(
      `Basic ${Buffer.from(`${EMAIL}:rotated-token`).toString('base64')}`,
    )
  })

  it('refuses an email that cannot be the user part of Basic auth, without echoing it', () => {
    for (const email of ['mailer', 'mail er@acme.com', 'mail:er@acme.com', 'a@b@acme.com']) {
      vi.stubEnv('CONFLUENCE_EMAIL', email)
      const error = thrown(resolveConfluenceConfig)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('CONFLUENCE_EMAIL is invalid')
      expect(String(error)).not.toContain(email)
    }
  })

  it('accepts a non-ASCII email and encodes the pair as UTF-8', () => {
    const email = `jos${String.fromCodePoint(0xe9)}@acme.com`
    vi.stubEnv('CONFLUENCE_EMAIL', email)
    const header = resolveConfluenceConfig().authorization
    expect(header).toBe(`Basic ${Buffer.from(`${email}:${TOKEN}`, 'utf8').toString('base64')}`)
    expect(Buffer.from(header.slice(6), 'base64').toString('utf8')).toBe(`${email}:${TOKEN}`)
  })

  it('refuses a token with spaces or non-ASCII characters, without echoing it', () => {
    for (const token of ['ATATT abc', `ATATT${String.fromCodePoint(0xe9)}`]) {
      vi.stubEnv('CONFLUENCE_API_TOKEN', token)
      const error = thrown(resolveConfluenceConfig)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('CONFLUENCE_API_TOKEN is invalid')
      expect(String(error)).not.toContain('ATATT')
    }
  })

  it('accepts a numeric CONFLUENCE_SPACE_ID and refuses a space key or other value', () => {
    vi.stubEnv('CONFLUENCE_SPACE_ID', ' 98765 ')
    expect(resolveConfluenceConfig().spaceId).toBe('98765')
    for (const value of ['ENG', '0', '-1', '1.5', '0123', '12345678901234567890']) {
      vi.stubEnv('CONFLUENCE_SPACE_ID', value)
      const error = thrown(resolveConfluenceConfig)
      expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
      expect(String(error)).toContain('CONFLUENCE_SPACE_ID is invalid')
      expect(String(error)).toContain('/spaces?keys=')
    }
  })
})

describe('CONFLUENCE_DOMAIN', () => {
  it('trims and lower-cases a hostname', () => {
    expect(validateConfluenceDomain('  ACME.Atlassian.NET ')).toBe('acme.atlassian.net')
    vi.stubEnv('CONFLUENCE_DOMAIN', 'Docs.Example.co.uk')
    expect(resolveConfluenceConfig().baseUrl).toBe('https://docs.example.co.uk/wiki/api/v2')
  })

  it.each([
    ['a scheme', 'https://acme.atlassian.net', 'without a scheme'],
    ['a path', 'acme.atlassian.net/wiki', 'without a path'],
    ['credentials', 'admin:hunter2@acme.atlassian.net', 'without credentials'],
    ['a user', 'admin@acme.atlassian.net', 'without credentials'],
    ['a port', 'acme.atlassian.net:443', 'without a port'],
    ['a query', 'acme.atlassian.net?x=1', 'without a path'],
    ['a fragment', 'acme.atlassian.net#x', 'without a path'],
    ['a backslash', 'acme.atlassian.net\\evil.com', 'without a path'],
    ['an IPv4 address', '169.254.169.254', 'not an IP address'],
    ['a single label', 'localhost', 'not an IP address'],
    ['an empty label', 'acme..atlassian.net', 'not an IP address'],
    ['a trailing dot', 'acme.atlassian.net.', 'not an IP address'],
    ['a leading hyphen', '-acme.atlassian.net', 'not an IP address'],
    ['an underscore', 'ac_me.atlassian.net', 'not an IP address'],
    ['a space', 'acme atlassian.net', 'not an IP address'],
  ])('refuses %s with a tagged error that never echoes the value', (_case, value, hint) => {
    vi.stubEnv('CONFLUENCE_DOMAIN', value)
    const error = thrown(resolveConfluenceConfig)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(error)).toContain('CONFLUENCE_DOMAIN is invalid')
    expect(String(error)).toContain(hint)
    expect(String(error)).not.toContain('hunter2')
    expect(String(error)).not.toContain(value)
  })

  it('refuses a hostname longer than 253 characters', () => {
    const long = `${'a'.repeat(60)}.`.repeat(5) + 'net'
    expect(() => validateConfluenceDomain(long)).toThrow('CONFLUENCE_DOMAIN is invalid')
  })
})

describe('CONFLUENCE_BASE_URL', () => {
  it('replaces the v2 base and derives the search base beside it', () => {
    vi.stubEnv('CONFLUENCE_BASE_URL', 'https://proxy.example.com/confluence/wiki/api/v2/')
    const config = resolveConfluenceConfig()
    expect(config.baseUrl).toBe('https://proxy.example.com/confluence/wiki/api/v2')
    expect(config.searchBaseUrl).toBe('https://proxy.example.com/confluence/wiki/rest/api')
    // Page links still point at the site.
    expect(config.siteUrl).toBe('https://acme.atlassian.net/wiki')
  })

  it('accepts the Atlassian API gateway that scoped tokens use', () => {
    vi.stubEnv('CONFLUENCE_BASE_URL', 'https://api.atlassian.com/ex/confluence/abc-123/wiki/api/v2')
    expect(resolveConfluenceConfig().searchBaseUrl).toBe(
      'https://api.atlassian.com/ex/confluence/abc-123/wiki/rest/api',
    )
  })

  it('allows plain http only for a loopback test double', () => {
    for (const url of ['http://localhost:8080/wiki/api/v2', 'http://127.0.0.1:9/api/v2']) {
      vi.stubEnv('CONFLUENCE_BASE_URL', url)
      expect(resolveConfluenceConfig().baseUrl).toBe(url)
    }
  })

  it.each([
    ['plain http off localhost', 'http://proxy.example.com/wiki/api/v2', 'https://'],
    [
      'credentials',
      'https://' + 'admin:hunter2' + '@proxy.example.com/wiki/api/v2',
      'without credentials',
    ],
    ['a query', 'https://proxy.example.com/wiki/api/v2?token=hunter2', 'without a query'],
    ['an empty query', 'https://proxy.example.com/wiki/api/v2?', 'without a query'],
    ['a fragment', 'https://proxy.example.com/wiki/api/v2#hunter2', 'without a query'],
    ['the v1 path', 'https://proxy.example.com/wiki/rest/api', 'ending in /api/v2'],
    ['the site only', 'https://acme.atlassian.net', 'ending in /api/v2'],
    ['a non-URL', 'hunter2 not a url', 'an absolute URL'],
    ['another scheme', 'ftp://proxy.example.com/wiki/api/v2', 'https://'],
  ])('refuses %s without echoing the value', (_case, value, hint) => {
    vi.stubEnv('CONFLUENCE_BASE_URL', value)
    const error = thrown(resolveConfluenceConfig)
    expect(error).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(error)).toContain('CONFLUENCE_BASE_URL is invalid')
    expect(String(error)).toContain(hint)
    expect(String(error)).not.toContain('hunter2')
  })
})

describe('basicAuthorization', () => {
  it('base64-encodes email:token', () => {
    expect(basicAuthorization('a@b.c', 't')).toBe('Basic YUBiLmM6dA==')
  })
})
