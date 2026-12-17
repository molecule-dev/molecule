/**
 * Tests for the shared target-URL and short-code validators.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { isShortLinkError, ShortLinkError } from '../errors.js'
import {
  isReservedShortLinkCode,
  isShortLinkCodeFormat,
  MAX_TARGET_URL_LENGTH,
  RESERVED_SHORT_LINK_CODES,
  SHORT_LINK_CODE_PATTERN,
  validateShortLinkCode,
  validateTargetUrl,
} from '../validation.js'

/**
 * Runs `fn` and returns the `ShortLinkError` it throws.
 *
 * @param fn - The call expected to throw.
 * @returns The thrown error.
 */
const thrown = (fn: () => unknown): ShortLinkError => {
  try {
    fn()
  } catch (error) {
    if (error instanceof ShortLinkError) return error
    throw error
  }
  throw new Error('expected a ShortLinkError, but nothing was thrown')
}

/** Builds a one-character string from a code point (keeps invisible characters visible in source). */
const cp = (codePoint: number): string => String.fromCodePoint(codePoint)

describe('validateTargetUrl', () => {
  it.each([
    ['https://example.com', 'https://example.com/'],
    ['http://example.com/path?q=1#frag', 'http://example.com/path?q=1#frag'],
    ['HTTPS://EXAMPLE.com/Path', 'https://example.com/Path'],
    ['https://example.com:8443/a', 'https://example.com:8443/a'],
    ['https://xn--bcher-kva.example/', 'https://xn--bcher-kva.example/'],
    ['https://example.com/%20encoded', 'https://example.com/%20encoded'],
    ['https:\\\\example.com\\path', 'https://example.com/path'],
  ])('accepts %s and returns the normalized href', (input, expected) => {
    expect(validateTargetUrl(input)).toBe(expected)
  })

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(document.cookie)',
    'javascript://example.com/%0Aalert(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'DATA:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    'vbscript:msgbox("x")',
    'ftp://example.com/file',
    'mailto:someone@example.com',
    'blob:https://example.com/uuid',
    'ws://example.com/socket',
    '//example.com/protocol-relative',
    '/relative/path',
    'example.com',
    'https://',
    'not a url',
  ])('rejects the disallowed or malformed target %s', (input) => {
    const error = thrown(() => validateTargetUrl(input))
    expect(error.code).toBe('invalid_target_url')
    expect(error.statusCode).toBe(400)
  })

  it.each([
    ['a newline', 'https://example.com/\nSet-Cookie:x=1'],
    ['a carriage return', 'https://example.com/\r\nLocation:https://evil.example'],
    ['a tab', 'https://exa\tmple.com/'],
    ['a NUL byte', `https://example.com/${cp(0x00)}`],
    ['DEL', `https://example.com/${cp(0x7f)}`],
    ['a C1 control (NEL)', `https://example.com/${cp(0x85)}`],
    ['a leading control char before javascript:', `${cp(0x01)}javascript:alert(1)`],
    ['a leading space', ' https://example.com/'],
    ['a trailing space', 'https://example.com/ '],
    ['an inner space', 'https://example.com/a b'],
    ['a no-break space', `https://example.com/a${cp(0xa0)}b`],
    ['a zero-width space', `https://exa${cp(0x200b)}mple.com/`],
    ['a right-to-left override', `https://example.com/${cp(0x202e)}gpj.exe`],
    ['a byte-order mark', `${cp(0xfeff)}https://example.com/`],
    ['a line separator', `https://example.com/${cp(0x2028)}`],
    ['a paragraph separator', `https://example.com/${cp(0x2029)}`],
  ])('rejects a URL containing %s', (_label, input) => {
    expect(thrown(() => validateTargetUrl(input)).code).toBe('invalid_target_url')
  })

  it('rejects embedded credentials (https://trusted.example@evil.example phishing)', () => {
    expect(thrown(() => validateTargetUrl('https://trusted.example@evil.example/')).code).toBe(
      'invalid_target_url',
    )
    expect(thrown(() => validateTargetUrl('https://' + 'user:pass' + '@example.com/')).code).toBe(
      'invalid_target_url',
    )
  })

  it.each([undefined, null, 42, {}, ['https://example.com'], ''])(
    'rejects the non-string or empty value %j',
    (input) => {
      expect(thrown(() => validateTargetUrl(input)).code).toBe('invalid_target_url')
    },
  )

  it('enforces the maximum length on the input and on the normalized form', () => {
    const base = 'https://example.com/'
    const atLimit = base + 'a'.repeat(MAX_TARGET_URL_LENGTH - base.length)
    expect(validateTargetUrl(atLimit)).toBe(atLimit)
    expect(thrown(() => validateTargetUrl(atLimit + 'a')).code).toBe('invalid_target_url')

    // `"` is percent-encoded to `%22` (3 chars) by normalization: short input, long href.
    const growsWhenNormalized = base + '"'.repeat(MAX_TARGET_URL_LENGTH - base.length)
    expect(growsWhenNormalized.length).toBe(MAX_TARGET_URL_LENGTH)
    expect(thrown(() => validateTargetUrl(growsWhenNormalized)).code).toBe('invalid_target_url')
  })

  it('keeps the URL parse failure as the cause', () => {
    expect(thrown(() => validateTargetUrl('not a url')).cause).toBeUndefined()
    expect(thrown(() => validateTargetUrl('http//missing-colon')).cause).toBeInstanceOf(TypeError)
  })
})

describe('short codes', () => {
  it('SHORT_LINK_CODE_PATTERN is exactly /^[A-Za-z0-9_-]{3,64}$/', () => {
    expect(SHORT_LINK_CODE_PATTERN.source).toBe('^[A-Za-z0-9_-]{3,64}$')
    expect(SHORT_LINK_CODE_PATTERN.flags).toBe('')
  })

  it.each(['abc', 'Spring-Sale_2026', 'a'.repeat(64), '___', '0-9'])(
    'accepts the code %s',
    (code) => {
      expect(isShortLinkCodeFormat(code)).toBe(true)
      expect(validateShortLinkCode(code)).toBe(code)
    },
  )

  it.each([
    'ab',
    'a'.repeat(65),
    'has space',
    'slash/code',
    '../etc',
    'dot.code',
    'percent%20',
    'quote"code',
    "semi;colon'--",
    `emoji${cp(0x1f600)}code`,
    `${cp(0xfc)}n${cp(0xef)}code`,
    'new\nline',
    'tab\tcode',
    `abc${cp(0x200b)}`,
    '',
  ])('rejects the malformed code %j as invalid_code', (code) => {
    expect(isShortLinkCodeFormat(code)).toBe(false)
    const error = thrown(() => validateShortLinkCode(code))
    expect(error.code).toBe('invalid_code')
    expect(error.statusCode).toBe(400)
  })

  it.each([undefined, null, 123, {}])('rejects the non-string code %j', (code) => {
    expect(isShortLinkCodeFormat(code)).toBe(false)
    expect(thrown(() => validateShortLinkCode(code)).code).toBe('invalid_code')
  })

  it.each(['api', 'admin', 'health', 'API', 'Admin', 'HEALTH', 'login', 'well-known'])(
    'rejects the reserved word %s in any letter case',
    (code) => {
      expect(isReservedShortLinkCode(code)).toBe(true)
      const error = thrown(() => validateShortLinkCode(code))
      expect(error.code).toBe('reserved_code')
      expect(isShortLinkError(error, 'reserved_code')).toBe(true)
    },
  )

  it('includes api, admin and health in the reserved list, all lower-case and well-formed', () => {
    expect(RESERVED_SHORT_LINK_CODES).toEqual(expect.arrayContaining(['api', 'admin', 'health']))
    for (const word of RESERVED_SHORT_LINK_CODES) {
      expect(word).toBe(word.toLowerCase())
      expect(isShortLinkCodeFormat(word)).toBe(true)
    }
  })

  it('applies extra reserved words case-insensitively on top of the defaults', () => {
    expect(isReservedShortLinkCode('Pricing', ['pricing'])).toBe(true)
    expect(isReservedShortLinkCode('pricing', ['PRICING'])).toBe(true)
    expect(isReservedShortLinkCode('admin', ['pricing'])).toBe(true)
    expect(isReservedShortLinkCode('pricing')).toBe(false)
    expect(thrown(() => validateShortLinkCode('PRICING', ['pricing'])).code).toBe('reserved_code')
  })

  it('does not treat a code that merely contains a reserved word as reserved', () => {
    expect(validateShortLinkCode('api-docs-2026')).toBe('api-docs-2026')
    expect(validateShortLinkCode('my-admin')).toBe('my-admin')
  })
})
