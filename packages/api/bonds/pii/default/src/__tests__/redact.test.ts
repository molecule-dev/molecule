/**
 * Tests for `redact()`: replacement modes, hash determinism and salting,
 * overlap resolution and offset integrity.
 *
 * @module
 */

import { createHmac } from 'node:crypto'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { detect, redact } from '../provider.js'

const SALT = 'unit-test-salt-0123456789'

const JWT =
  'eyJhbGci' +
  'OiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

/**
 * The expected hash token, computed independently of the implementation.
 *
 * @param tag - The placeholder tag.
 * @param canonical - The canonical value.
 * @param salt - The HMAC key.
 * @returns `[TAG:<16 hex>]`.
 */
const expectedHash = (tag: string, canonical: string, salt = SALT): string =>
  `[${tag}:${createHmac('sha256', salt).update(`${tag}:${canonical}`).digest('hex').slice(0, 16)}]`

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('placeholder mode (default)', () => {
  it('replaces each match with its type tag', () => {
    const text = `Mail jane@example.com, card 4111 1111 1111 1111, ip 10.0.0.1, ssn 123-45-6789, iban DE89370400440532013000, jwt ${JWT}, key ${'AKIA'}${'IOSFODNN7EXAMPLE'}, tel +44 20 7946 0958`
    expect(redact(text).text).toBe(
      'Mail [EMAIL], card [CREDIT_CARD], ip [IP_ADDRESS], ssn [SSN], iban [IBAN], jwt [JWT], key [API_KEY], tel [PHONE]',
    )
  })

  it('reports replaced spans with ORIGINAL offsets and no raw value', () => {
    const text = 'a jane@example.com b 4111111111111111'
    const result = redact(text)
    expect(result).toEqual({
      text: 'a [EMAIL] b [CREDIT_CARD]',
      matches: [
        { type: 'email', start: 2, end: 18, confidence: 0.95, replacement: '[EMAIL]' },
        {
          type: 'credit_card',
          start: 21,
          end: 37,
          confidence: 0.95,
          label: 'visa',
          replacement: '[CREDIT_CARD]',
        },
      ],
      redactedCount: 2,
    })
    for (const match of result.matches) expect(match).not.toHaveProperty('value')
  })

  it('names custom matches by their label in upper snake case', () => {
    const customPatterns = [
      { label: 'employee id', pattern: /EMP-\d+/ },
      { label: '***', pattern: /XYZ/ },
    ]
    expect(redact('EMP-42 and XYZ', { customPatterns }).text).toBe('[EMPLOYEE_ID] and [CUSTOM]')
  })

  it('returns the text unchanged when nothing is found', () => {
    expect(redact('Nothing to see here.')).toEqual({
      text: 'Nothing to see here.',
      matches: [],
      redactedCount: 0,
    })
    expect(redact('')).toEqual({ text: '', matches: [], redactedCount: 0 })
  })

  it('redacts only the selected types', () => {
    expect(redact('jane@example.com 10.0.0.1', { types: ['ip_address'] }).text).toBe(
      'jane@example.com [IP_ADDRESS]',
    )
  })
})

describe('mask mode', () => {
  it('masks letters and digits and keeps the shape', () => {
    expect(redact('Card 4111-1111-1111-1111', { mode: 'mask' }).text).toBe(
      'Card ****-****-****-****',
    )
    expect(redact('jane@example.com', { mode: 'mask' }).text).toBe('****@*******.***')
  })

  it('keeps the last N letters/digits with preserveLast', () => {
    expect(redact('Card 5555 5555 5555 4444', { mode: 'mask', preserveLast: 4 }).text).toBe(
      'Card **** **** **** 4444',
    )
    expect(redact('SSN 123-45-6789', { mode: 'mask', preserveLast: 4 }).text).toBe(
      'SSN ***-**-6789',
    )
  })

  it('never reveals more than half of a match', () => {
    // 9 digits: at most 4 stay visible.
    expect(redact('SSN 123-45-6789', { mode: 'mask', preserveLast: 100 }).text).toBe(
      'SSN ***-**-6789',
    )
    expect(redact('Card 4111111111111111', { mode: 'mask', preserveLast: 12 }).text).toBe(
      'Card ********11111111',
    )
    expect(redact('ip 10.0.0.1', { mode: 'mask', preserveLast: 10 }).text).toBe('ip **.*.0.1')
  })

  it('masks letters of any script in custom matches', () => {
    expect(
      redact('Name: José Ñúñez', {
        mode: 'mask',
        customPatterns: [{ label: 'name', pattern: /José Ñúñez/u }],
      }).text,
    ).toBe('Name: **** *****')
  })

  it('ignores preserveLast outside mask mode', () => {
    expect(redact('4111111111111111', { preserveLast: 4 }).text).toBe('[CREDIT_CARD]')
  })
})

describe('remove mode', () => {
  it('deletes matches and reports empty replacements', () => {
    const result = redact('Email jane@example.com now', { mode: 'remove' })
    expect(result.text).toBe('Email  now')
    expect(result.matches).toMatchObject([{ type: 'email', start: 6, end: 22, replacement: '' }])
  })
})

describe('hash mode', () => {
  it('emits [TAG:hmac16] keyed by the salt', () => {
    const result = redact('Email jane@example.com', { mode: 'hash', hashSalt: SALT })
    expect(result.text).toBe(`Email ${expectedHash('EMAIL', 'jane@example.com')}`)
    expect(result.text).toMatch(/^Email \[EMAIL:[0-9a-f]{16}\]$/)
  })

  it('is deterministic across calls', () => {
    const text = 'jane@example.com 4111111111111111 +1 212 555 0100'
    expect(redact(text, { mode: 'hash', hashSalt: SALT }).text).toBe(
      redact(text, { mode: 'hash', hashSalt: SALT }).text,
    )
  })

  it('changes with the salt', () => {
    const a = redact('jane@example.com', { mode: 'hash', hashSalt: SALT }).text
    const b = redact('jane@example.com', { mode: 'hash', hashSalt: `${SALT}-other` }).text
    expect(a).not.toBe(b)
  })

  it('hashes different spellings of one value alike', () => {
    const hash = (text: string): string => redact(text, { mode: 'hash', hashSalt: SALT }).text
    expect(hash('JANE@Example.COM')).toBe(hash('jane@example.com'))
    expect(hash('4111 1111 1111 1111')).toBe(hash('4111-1111-1111-1111'))
    expect(hash('4111 1111 1111 1111')).toBe(expectedHash('CREDIT_CARD', '4111111111111111'))
    expect(hash('+1 212 555 0100')).toBe(hash('(212) 555-0100'))
    expect(hash('+1 212 555 0100')).toBe(expectedHash('PHONE', '2125550100'))
    expect(hash('0044 20 7946 0958')).toBe(hash('+44 20 7946 0958'))
    expect(hash('de89 3704 0044 0532 0130 00')).toBe(hash('DE89370400440532013000'))
    expect(hash('123 45 6789')).toBe(hash('123-45-6789'))
    expect(hash('2001:DB8::1')).toBe(hash('2001:db8::1'))
  })

  it('separates types and custom labels in the hash input', () => {
    const customPatterns = [{ label: 'order', pattern: /ORD-\d+/ }]
    expect(redact('ORD-7', { mode: 'hash', hashSalt: SALT, customPatterns }).text).toBe(
      expectedHash('ORDER', 'ORD-7'),
    )
  })

  it('falls back to the PII_HASH_SALT environment variable', () => {
    vi.stubEnv('PII_HASH_SALT', SALT)
    expect(redact('jane@example.com', { mode: 'hash' }).text).toBe(
      expectedHash('EMAIL', 'jane@example.com'),
    )
  })

  it('prefers options.hashSalt over the environment', () => {
    vi.stubEnv('PII_HASH_SALT', 'environment-salt-0123456789')
    expect(redact('jane@example.com', { mode: 'hash', hashSalt: SALT }).text).toBe(
      expectedHash('EMAIL', 'jane@example.com'),
    )
  })

  it('throws a 503 config error naming PII_HASH_SALT when no salt is set — even for PII-free text', () => {
    vi.stubEnv('PII_HASH_SALT', '')
    let caught: unknown
    try {
      redact('no pii here', { mode: 'hash' })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect(caught).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(caught)).toMatch(/PII_HASH_SALT is not set/)
    expect(String(caught)).toMatch(/openssl rand -hex 32/)
  })

  it('rejects a salt shorter than 16 characters', () => {
    expect(() => redact('x', { mode: 'hash', hashSalt: 'short' })).toThrow(RangeError)
    expect(() => redact('x', { mode: 'hash', hashSalt: '' })).toThrow(/at least 16 characters/)
    vi.stubEnv('PII_HASH_SALT', 'tooshort')
    expect(() => redact('x', { mode: 'hash' })).toThrow(/PII_HASH_SALT must be at least 16/)
  })

  it('needs no salt in other modes', () => {
    vi.stubEnv('PII_HASH_SALT', '')
    expect(() => redact('jane@example.com', { mode: 'placeholder' })).not.toThrow()
    expect(() => redact('jane@example.com', { hashSalt: 'short' })).not.toThrow()
  })
})

describe('overlap resolution', () => {
  it('lets a span that contains another win (no partial leak)', () => {
    // The card number is the email's local part; the whole address goes.
    expect(redact('mail 4111111111111111@example.com').text).toBe('mail [EMAIL]')
  })

  it('reports a Bearer JWT once, as a JWT', () => {
    const result = redact(`Authorization: Bearer ${JWT}`)
    expect(result.text).toBe('Authorization: Bearer [JWT]')
    expect(result.redactedCount).toBe(1)
  })

  it('merges partly overlapping spans into one, typed by priority', () => {
    const text = 'call 212-555-0100 ext 7 now'
    const result = redact(text, {
      customPatterns: [{ label: 'extension', pattern: /555-0100 ext \d+/ }],
    })
    expect(result.text).toBe('call [EXTENSION] now')
    expect(result.matches).toMatchObject([{ type: 'custom', start: 5, end: 23 }])
    expect(text.slice(5, 23)).toBe('212-555-0100 ext 7')
  })

  it('keeps adjacent spans separate', () => {
    const result = redact('ABCD', {
      customPatterns: [
        { label: 'first', pattern: /AB/ },
        { label: 'second', pattern: /CD/ },
      ],
    })
    expect(result.text).toBe('[FIRST][SECOND]')
    expect(result.matches.map(({ start, end }) => [start, end])).toEqual([
      [0, 2],
      [2, 4],
    ])
  })

  it('collapses identical spans from two detectors into one match', () => {
    // NANP and international detectors both claim this number.
    expect(detect('+1 212 555 0100', { types: ['phone'] })).toEqual([
      { type: 'phone', start: 0, end: 15, value: '+1 212 555 0100', confidence: 0.9 },
    ])
  })

  it('lets a containing custom span swallow built-in matches inside it', () => {
    const customPatterns = [{ label: 'record', pattern: /<rec>[^<]*<\/rec>/ }]
    expect(redact('x <rec>jane@example.com 10.0.0.1</rec> y', { customPatterns }).text).toBe(
      'x [RECORD] y',
    )
  })

  it('rebuilds the text exactly from the matches (offset integrity)', () => {
    const text = `${'jane@example.com '.repeat(3)}| 4111 1111 1111 1111 | ${JWT} | DE89 3704 0044 0532 0130 00 | +44 20 7946 0958 | 10.0.0.1`
    const result = redact(text, { mode: 'remove' })
    let rebuilt = ''
    let cursor = 0
    for (const match of result.matches) {
      rebuilt += text.slice(cursor, match.start) + match.replacement
      cursor = match.end
    }
    rebuilt += text.slice(cursor)
    expect(rebuilt).toBe(result.text)
    expect(result.redactedCount).toBe(8)
    expect(result.text).toBe('   |  |  |  |  | ')
  })
})
