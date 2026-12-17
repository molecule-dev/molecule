/**
 * Tests for the shared magic-link input rules.
 *
 * @module
 */

import { inspect } from 'node:util'

import { describe, expect, it } from 'vitest'

import { isMagicLinkError, MagicLinkError } from '../errors.js'
import type { MagicLinkIssued } from '../types.js'
import {
  DEFAULT_MAGIC_LINK_TTL_SECONDS,
  hideMagicLinkToken,
  isSafeMagicLinkRedirect,
  MAX_MAGIC_LINK_EMAIL_LENGTH,
  MAX_MAGIC_LINK_REDIRECT_LENGTH,
  MAX_MAGIC_LINK_TTL_SECONDS,
  normalizeMagicLinkEmail,
  resolveMagicLinkTtl,
  validateMagicLinkRedirect,
} from '../validation.js'

/**
 * Runs a call expected to throw a `MagicLinkError` and returns it.
 *
 * @param call - The call.
 * @returns The thrown error.
 */
const thrown = (call: () => unknown): MagicLinkError => {
  try {
    call()
  } catch (error) {
    if (error instanceof MagicLinkError) return error
    throw error
  }
  throw new Error('expected a MagicLinkError')
}

describe('normalizeMagicLinkEmail', () => {
  it('trims and lowercases', () => {
    expect(normalizeMagicLinkEmail('  Ada.Lovelace@Example.COM \n')).toBe(
      'ada.lovelace@example.com',
    )
  })

  it.each([
    'user+tag@example.com',
    "o'brien@example.co.uk",
    'a_b-c@sub-domain.example.org',
    'x@xn--bcher-kva.example',
    'jörg@bücher.de',
    'first.last@a1.io',
  ])('accepts the plain address %s', (email) => {
    expect(normalizeMagicLinkEmail(email)).toBe(email.toLowerCase())
  })

  it.each([
    ['a non-string', 42],
    ['undefined', undefined],
    ['an empty string', ''],
    ['no @', 'example.com'],
    ['two @', 'a@b@example.com'],
    ['a comma-joined second recipient', 'victim@example.com,attacker@evil.com'],
    ['a semicolon-joined second recipient', 'victim@example.com;attacker@evil.com'],
    ['a display name', 'Victim <victim@example.com>'],
    ['a quoted local part', '"a b"@example.com'],
    ['inner whitespace', 'a b@example.com'],
    ['a CRLF header injection', 'a@example.com\r\nBcc: attacker@evil.com'],
    ['a leading dot', '.a@example.com'],
    ['a doubled dot', 'a..b@example.com'],
    ['a single-label domain', 'a@localhost'],
    ['an empty domain label', 'a@example..com'],
    ['a hyphen-edged label', 'a@-example.com'],
    ['an IP literal', 'a@[127.0.0.1]'],
    ['an over-long local part', `${'a'.repeat(65)}@example.com`],
    ['an over-long address', `a@${'b'.repeat(MAX_MAGIC_LINK_EMAIL_LENGTH)}.com`],
  ])('refuses %s', (_label, email) => {
    const error = thrown(() => normalizeMagicLinkEmail(email))
    expect(isMagicLinkError(error, 'invalid_email')).toBe(true)
    expect(error.message).toBe('Enter a valid email address.')
  })
})

describe('validateMagicLinkRedirect', () => {
  it.each(['/', '/dashboard', '/settings?tab=billing#plan', '/a/b/../c', '/search?q=a%2Fb'])(
    'accepts the same-origin path %s unchanged',
    (path) => {
      expect(validateMagicLinkRedirect(path)).toBe(path)
      expect(isSafeMagicLinkRedirect(path)).toBe(true)
    },
  )

  it.each([
    ['a non-string', 7],
    ['undefined', undefined],
    ['an empty string', ''],
    ['a protocol-relative URL', '//evil.com'],
    ['a backslash host', '/\\evil.com'],
    ['a backslash anywhere', '/a\\b'],
    ['an absolute URL', 'https://evil.com/'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a relative path', 'dashboard'],
    ['a tab that browsers drop', '/\t/evil.com'],
    ['a newline that browsers drop', '/\n/evil.com'],
    ['a space', '/a b'],
    ['a zero-width character', '/​/evil.com'],
    ['dot segments resolving to //', '/..//evil.com'],
    ['an over-long path', `/${'a'.repeat(MAX_MAGIC_LINK_REDIRECT_LENGTH)}`],
  ])('refuses %s', (_label, path) => {
    const error = thrown(() => validateMagicLinkRedirect(path))
    expect(isMagicLinkError(error, 'invalid_redirect')).toBe(true)
    expect(isSafeMagicLinkRedirect(path)).toBe(false)
  })
})

describe('resolveMagicLinkTtl', () => {
  it('defaults to 15 minutes', () => {
    expect(DEFAULT_MAGIC_LINK_TTL_SECONDS).toBe(900)
    expect(resolveMagicLinkTtl(undefined)).toBe(900)
    expect(resolveMagicLinkTtl(null)).toBe(900)
  })

  it('uses a given default', () => {
    expect(resolveMagicLinkTtl(undefined, 300)).toBe(300)
  })

  it('keeps a lifetime within the cap', () => {
    expect(resolveMagicLinkTtl(1)).toBe(1)
    expect(resolveMagicLinkTtl(600)).toBe(600)
    expect(resolveMagicLinkTtl(3600)).toBe(3600)
  })

  it('caps lifetimes and defaults to 1 hour', () => {
    expect(MAX_MAGIC_LINK_TTL_SECONDS).toBe(3600)
    expect(resolveMagicLinkTtl(86_400)).toBe(3600)
    expect(resolveMagicLinkTtl(undefined, 7200)).toBe(3600)
  })

  it.each([
    ['zero', 0],
    ['a negative number', -60],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['a numeric string', '900'],
  ])('refuses %s', (_label, ttl) => {
    expect(
      isMagicLinkError(
        thrown(() => resolveMagicLinkTtl(ttl)),
        'invalid_ttl',
      ),
    ).toBe(true)
  })

  it('refuses an invalid default', () => {
    expect(
      isMagicLinkError(
        thrown(() => resolveMagicLinkTtl(undefined, 0)),
        'invalid_ttl',
      ),
    ).toBe(true)
  })
})

describe('hideMagicLinkToken', () => {
  const issued: MagicLinkIssued = {
    id: 'link-1',
    token: 'secret-token-value',
    email: 'ada@example.com',
    expiresAt: '2026-12-17T12:15:00.000Z',
  }

  it('keeps the token readable', () => {
    const hidden = hideMagicLinkToken(issued)
    const { token } = hidden

    expect(hidden.token).toBe('secret-token-value')
    expect(token).toBe('secret-token-value')
    expect(hidden).toEqual({ id: 'link-1', email: 'ada@example.com', expiresAt: issued.expiresAt })
  })

  it('leaves the token out of JSON, spreads, keys and inspection', () => {
    const hidden = hideMagicLinkToken(issued)

    expect(JSON.stringify(hidden)).not.toContain('secret-token-value')
    expect(JSON.parse(JSON.stringify(hidden))).toEqual({
      id: 'link-1',
      email: 'ada@example.com',
      expiresAt: '2026-12-17T12:15:00.000Z',
    })
    expect({ ...hidden }).not.toHaveProperty('token')
    expect(Object.keys(hidden)).toEqual(['id', 'email', 'expiresAt'])
    expect(inspect(hidden)).not.toContain('secret-token-value')
  })

  it('makes the token read-only and leaves the input untouched', () => {
    const hidden = hideMagicLinkToken(issued)

    expect(() => {
      Object.assign(hidden, { token: 'replaced' })
    }).toThrow(TypeError)
    expect(hidden.token).toBe('secret-token-value')
    expect(Object.keys(issued)).toContain('token')
    expect(hidden).not.toBe(issued)
  })
})
