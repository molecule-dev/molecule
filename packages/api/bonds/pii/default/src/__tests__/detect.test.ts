/**
 * Tests for `detect()`: what each detector finds, what it must not find, and
 * the invariants every result keeps.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { PiiEntityType, PiiMatch } from '@molecule/api-pii'

import { detect } from '../provider.js'

/**
 * The `[type, value]` pairs `detect()` reports for a text.
 *
 * @param text - The text to scan.
 * @param types - Optional type filter.
 * @returns The pairs, in order.
 */
const found = (text: string, types?: PiiEntityType[]): Array<[PiiEntityType, string]> =>
  detect(text, types ? { types } : undefined).map((match) => [match.type, match.value])

const JWT =
  'eyJhbGci' +
  'OiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIiwiaWF0IjoxNTE2MjM5MDIyfQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'

describe('email', () => {
  it.each([
    'jane@example.com',
    'jane.doe+tag@mail.example.co.uk',
    'J_Doe-99%x@sub-domain.example.io',
    'a@b.co',
  ])('finds %s', (email) => {
    expect(found(`Contact: ${email}.`, ['email'])).toEqual([['email', email]])
  })

  it('finds several addresses with exact offsets', () => {
    const text = 'from a@x.io to b@y.io'
    expect(detect(text, { types: ['email'] })).toEqual([
      { type: 'email', start: 5, end: 11, value: 'a@x.io', confidence: 0.95 },
      { type: 'email', start: 15, end: 21, value: 'b@y.io', confidence: 0.95 },
    ])
  })

  it.each([
    'logo@2x.png',
    'icon@3x.webp',
    'pkg@1.0.json',
    '@scope/package',
    'user@localhost',
    'user@domain.c',
    'not an @ email',
    'jane@@example.com',
    '.jane@example',
  ])('ignores %s', (text) => {
    expect(found(text, ['email'])).toEqual([])
  })
})

describe('phone', () => {
  it.each([
    '+1 212 555 0100',
    '+1-212-555-0100',
    '+44 20 7946 0958',
    '+44 (0) 20 7946 0958',
    '+49 30 901820',
    '+33 1 23 45 67 89',
    '+819012345678',
    '0044 20 7946 0958',
    '(212) 555-0100',
    '212-555-0100',
    '212.555.0100',
    '1-800-555-0199',
    '+1 (212) 555-0100',
  ])('finds %s', (phone) => {
    expect(found(`Reach me at ${phone} today`, ['phone'])).toEqual([['phone', phone]])
  })

  it('finds bare or national numbers only after a phone keyword', () => {
    expect(found('Phone: 2125550100', ['phone'])).toEqual([['phone', '2125550100']])
    expect(found('call me on 020 7946 0958', ['phone'])).toEqual([['phone', '020 7946 0958']])
    expect(found('mobile 07700 900123', ['phone'])).toEqual([['phone', '07700 900123']])
    expect(found('tel. (020) 7946 0958', ['phone'])).toEqual([['phone', '(020) 7946 0958']])
    expect(found('Order 2125550100 shipped', ['phone'])).toEqual([])
    expect(found('Ref 020 7946 0958', ['phone'])).toEqual([])
  })

  it('splits two space-separated numbers instead of merging them', () => {
    expect(found('Numbers: +44 20 7946 0958 +1 212 555 0100', ['phone'])).toEqual([
      ['phone', '+44 20 7946 0958'],
      ['phone', '+1 212 555 0100'],
    ])
    expect(found('212-555-0100 212-555-0199', ['phone'])).toEqual([
      ['phone', '212-555-0100'],
      ['phone', '212-555-0199'],
    ])
  })

  it.each([
    'Released 2026-12-17',
    'on 17.12.2026 at 10:30',
    'version 1.2.3.4',
    'IP 192.168.100.200',
    'pi is 3.14159265358979',
    'Order #12345678',
    'Call at 2 p.m.',
    'phone 1734451200',
    'tel 12345',
    '+1 2',
    '+12345',
    'ISBN 978-3-16-148410-0',
    'id 123e4567-e89b-12d3-a456-426614174000',
    'room 212-555-01000',
    '10-212-555-0100',
    '212--555--0100',
    '+44 ((20)) 7946 0958',
  ])('ignores %s', (text) => {
    expect(found(text, ['phone'])).toEqual([])
  })
})

describe('ssn', () => {
  it.each(['123-45-6789', '123 45 6789', '078-05-1120', '899-99-9999'])('finds %s', (ssn) => {
    expect(found(`SSN on file: ${ssn}`, ['ssn'])).toEqual([['ssn', ssn]])
  })

  it('finds a bare 9-digit SSN only after an SSN keyword', () => {
    expect(found('SSN: 123456789', ['ssn'])).toEqual([['ssn', '123456789']])
    expect(found('Social Security Number 123456789', ['ssn'])).toEqual([['ssn', '123456789']])
    expect(found('Invoice 123456789', ['ssn'])).toEqual([])
  })

  it.each([
    '000-12-3456',
    '666-12-3456',
    '900-12-3456',
    '999-99-9999',
    '123-00-4567',
    '123-45-0000',
    '123-45 6789',
    '1123-45-6789',
    '123-45-67890',
    'SSN 000123456',
    'zip 12345-6789',
    '1 123 45 6789',
    '123 45 6789 0',
  ])('rejects %s', (text) => {
    expect(found(text, ['ssn'])).toEqual([])
  })
})

describe('credit_card', () => {
  it.each([
    ['4111111111111111', 'visa'],
    ['4111 1111 1111 1111', 'visa'],
    ['4111-1111-1111-1111', 'visa'],
    ['4222222222222', 'visa'],
    ['5555 5555 5555 4444', 'mastercard'],
    ['2221 0000 0000 0009', 'mastercard'],
    ['3782 822463 10005', 'amex'],
    ['6011111111111117', 'discover'],
    ['3530111333300000', 'jcb'],
    ['3056 930902 5904', 'diners'],
  ])('finds %s (%s)', (card, brand) => {
    const matches = detect(`Card: ${card} exp 12/27`, { types: ['credit_card'] })
    expect(matches).toEqual([
      {
        type: 'credit_card',
        start: 6,
        end: 6 + card.length,
        value: card,
        confidence: 0.95,
        label: brand,
      },
    ])
  })

  it('reports a Luhn-valid number from no known issuer with lower confidence', () => {
    expect(detect('n 2000000000000006', { types: ['credit_card'] })).toEqual([
      { type: 'credit_card', start: 2, end: 18, value: '2000000000000006', confidence: 0.8 },
    ])
  })

  it('finds cards listed side by side and before a CVV', () => {
    expect(found('Cards 4111111111111111 5555555555554444 cvv 123', ['credit_card'])).toEqual([
      ['credit_card', '4111111111111111'],
      ['credit_card', '5555555555554444'],
    ])
    expect(found('4111 1111 1111 1111 123', ['credit_card'])).toEqual([
      ['credit_card', '4111 1111 1111 1111'],
    ])
  })

  it.each([
    '4111111111111112',
    '4111 1111 1111 1112',
    '1234567812345678',
    '0000000000000000',
    '4444444444444444 4',
    '44444444444444444',
    '7992739871300003',
    '41111111111111111111',
    '4111 1111-1111 1111',
    'order-4111111111111111',
    'v4111111111111111',
    '4111111111111111.5',
    '424242424242',
  ])('rejects %s', (text) => {
    expect(found(text, ['credit_card'])).toEqual([])
  })
})

describe('iban', () => {
  it.each([
    ['DE89370400440532013000', 'DE'],
    ['DE89 3704 0044 0532 0130 00', 'DE'],
    ['GB82 WEST 1234 5698 7654 32', 'GB'],
    ['gb82west12345698765432', 'GB'],
    ['FR14 2004 1010 0505 0001 3M02 606', 'FR'],
    ['NO93 8601 1117 947', 'NO'],
  ])('finds %s', (iban, country) => {
    const matches = detect(`IBAN: ${iban}, thanks`, { types: ['iban'] })
    expect(matches).toEqual([
      {
        type: 'iban',
        start: 6,
        end: 6 + iban.length,
        value: iban,
        confidence: 0.95,
        label: country,
      },
    ])
  })

  it('stops at the country length when more text follows', () => {
    expect(found('DE89 3704 0044 0532 0130 00 BANK REF 77', ['iban'])).toEqual([
      ['iban', 'DE89 3704 0044 0532 0130 00'],
    ])
  })

  it('finds an IBAN that starts inside a longer candidate', () => {
    expect(found('XX12 DE89 3704 0044 0532 0130 00', ['iban'])).toEqual([
      ['iban', 'DE89 3704 0044 0532 0130 00'],
    ])
  })

  it.each([
    'DE89370400440532013001',
    'DE8937040044053201300',
    'DE893704004405320130001',
    'XX89370400440532013000',
    'ADE89370400440532013000',
    'AB12CDEFGHIJKLMNOP',
  ])('rejects %s', (text) => {
    expect(found(text, ['iban'])).toEqual([])
  })
})

describe('ip_address', () => {
  it.each([
    ['192.168.1.1', 'ipv4'],
    ['203.0.113.7', 'ipv4'],
    ['2001:db8::1', 'ipv6'],
    ['2001:0db8:85a3:0000:0000:8a2e:0370:7334', 'ipv6'],
    ['::ffff:192.0.2.128', 'ipv6'],
    ['fe80::1ff:fe23:4567:890a', 'ipv6'],
  ])('finds %s', (ip, label) => {
    const matches = detect(`client=${ip};`, { types: ['ip_address'] })
    expect(matches).toMatchObject([{ type: 'ip_address', value: ip, label }])
  })

  it('finds a bracketed IPv6 with a port', () => {
    expect(found('http://[2001:db8::1]:8080/', ['ip_address'])).toEqual([
      ['ip_address', '2001:db8::1'],
    ])
  })

  it('finds an IPv4 host in a URL but not a version in a user agent', () => {
    expect(found('GET http://10.0.0.1/admin', ['ip_address'])).toEqual([['ip_address', '10.0.0.1']])
    expect(found('path 10.0.0.1/24', ['ip_address'])).toEqual([['ip_address', '10.0.0.1']])
    const userAgent =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    expect(found(userAgent, ['ip_address'])).toEqual([])
    expect(found(`${userAgent} from 203.0.113.7`, ['ip_address'])).toEqual([
      ['ip_address', '203.0.113.7'],
    ])
  })

  it('reports an IPv4-suffixed IPv6 address once, not twice', () => {
    expect(found('from ::ffff:192.0.2.128 ok', ['ip_address'])).toEqual([
      ['ip_address', '::ffff:192.0.2.128'],
    ])
  })

  it.each([
    '256.1.1.1',
    '1.2.3',
    '1.2.3.4.5',
    'OID 1.3.6.1.4.1',
    'v1.2.3.4',
    '01.02.03.04',
    'at 12:30:45',
    'std::vector',
    'a::b',
    '::1',
    'MAC 00:1A:2B:3C:4D:5E',
    '1:2:3:4:5:6:7:8:9',
  ])('ignores %s', (text) => {
    expect(found(text, ['ip_address'])).toEqual([])
  })
})

describe('jwt', () => {
  it('finds a JWT', () => {
    expect(detect(`token=${JWT}&x=1`, { types: ['jwt'] })).toEqual([
      { type: 'jwt', start: 6, end: 6 + JWT.length, value: JWT, confidence: 0.98 },
    ])
  })

  it('finds an unsigned JWT (empty signature)', () => {
    const unsigned = 'eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.'
    expect(found(`t ${unsigned} end`, ['jwt'])).toEqual([['jwt', unsigned]])
  })

  it.each([
    'eyJhbGciOiJIUzI1NiJ9',
    'eyJ.eyJ.x',
    'xeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc',
    'abc.def.ghi',
  ])('ignores %s', (text) => {
    expect(found(text, ['jwt'])).toEqual([])
  })
})

describe('api_key', () => {
  const random36 = 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'
  it.each([
    [`sk-proj-${random36}`, 'openai'],
    [`sk-ant-api03-${random36}`, 'anthropic'],
    [`sk-${random36}`, 'secret_key'],
    [`sk_live_${random36}`, 'stripe'],
    [`pk_live_${random36}`, 'stripe'],
    [`rk_test_${random36}`, 'stripe'],
    [`whsec_${random36}`, 'stripe_webhook_secret'],
    [`ghp_${random36}`, 'github'],
    [`github_pat_11ABCDEFG0123456789_${random36}`, 'github'],
    [`glpat-${random36.slice(0, 20)}`, 'gitlab'],
    ['AKIA' + 'IOSFODNN7EXAMPLE', 'aws_access_key_id'],
    [`AIza${random36.slice(0, 35)}`, 'google'],
    [`${'xoxb'}-1234567890-${random36}`, 'slack'],
    [`SG.${random36.slice(0, 22)}.${random36}${random36.slice(0, 7)}`, 'sendgrid'],
    [`npm_${random36}`, 'npm'],
    [`hf_${random36.slice(0, 34)}`, 'huggingface'],
    [`gsk_${random36}${random36.slice(0, 16)}`, 'groq'],
    [`xai-${random36}${random36.slice(0, 16)}`, 'xai'],
    ['shpat_' + '0123456789abcdef0123456789abcdef', 'shopify'],
    ['SK' + '0123456789abcdef0123456789abcdef', 'twilio'],
    [`dop_v1_${'0123456789abcdef'.repeat(4)}`, 'digitalocean'],
  ])('finds %s (%s)', (key, label) => {
    expect(detect(`key="${key}"`, { types: ['api_key'] })).toMatchObject([
      { type: 'api_key', start: 5, end: 5 + key.length, value: key, label },
    ])
  })

  it('finds Bearer tokens and Basic credentials', () => {
    expect(
      detect('Authorization: Bearer abc123DEF456ghi789', { types: ['api_key'] }),
    ).toMatchObject([{ value: 'abc123DEF456ghi789', label: 'bearer_token' }])
    expect(
      detect('{"authorization": "Basic dXNlcjpwYXNzd29yZA=="}', { types: ['api_key'] }),
    ).toMatchObject([{ value: 'dXNlcjpwYXNzd29yZA==', label: 'basic_auth' }])
  })

  it('finds a whole PEM private key block', () => {
    const pem =
      '-----BEGIN ' +
      'RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA7\nabc+/=\n-----END RSA PRIVATE KEY-----'
    expect(found(`key:\n${pem}\nrest`, ['api_key'])).toEqual([['api_key', pem]])
    const openssh =
      '-----BEGIN ' +
      'OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----'
    expect(found(openssh, ['api_key'])).toEqual([['api_key', openssh]])
  })

  it('finds the body of a truncated private key', () => {
    const truncated =
      '-----BEGIN ' + 'PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\nBKcwggSjAgEAAoIB'
    expect(found(`${truncated}\n... (truncated)`, ['api_key'])).toEqual([['api_key', truncated]])
  })

  it.each([
    'sk-' + 'learn-is-a-python-library-for-ml',
    'use the sk- prefix',
    'sk_test_' + 'abcdefghijklmnopqrstuv',
    'ghp_short1',
    'the bearer of bad news is here',
    'Bearer instrumentsAreNotTokens',
    'Basic understanding of algebra',
    'AKIAIOSFODNN7EXAMPLEX',
    'xAKIAIOSFODNN7EXAMPLE',
    '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkq\n-----END PUBLIC KEY-----',
  ])('ignores %s', (text) => {
    expect(found(text, ['api_key'])).toEqual([])
  })
})

describe('custom patterns', () => {
  it('reports custom matches with their label and full confidence', () => {
    expect(
      detect('Ticket EMP-004211 and EMP-000007', {
        customPatterns: [{ label: 'employee_id', pattern: /\bEMP-\d{6}\b/ }],
      }),
    ).toEqual([
      {
        type: 'custom',
        start: 7,
        end: 17,
        value: 'EMP-004211',
        confidence: 1,
        label: 'employee_id',
      },
      {
        type: 'custom',
        start: 22,
        end: 32,
        value: 'EMP-000007',
        confidence: 1,
        label: 'employee_id',
      },
    ])
  })

  it('keeps the pattern flags and never touches the caller RegExp', () => {
    const pattern = /case-(\d+)/gi
    pattern.lastIndex = 5
    const matches = detect('CASE-12 case-34', { customPatterns: [{ label: 'case', pattern }] })
    expect(matches.map((match) => match.value)).toEqual(['CASE-12', 'case-34'])
    expect(pattern.lastIndex).toBe(5)
  })

  it('ignores a sticky flag and skips empty matches without looping', () => {
    const matches = detect('a1 b2', {
      customPatterns: [
        { label: 'digit', pattern: /\d/y },
        { label: 'empty', pattern: /x*/ },
      ],
    })
    expect(matches.map((match) => [match.label, match.value])).toEqual([
      ['digit', '1'],
      ['digit', '2'],
    ])
  })

  it('runs custom patterns whatever `types` holds', () => {
    const customPatterns = [{ label: 'order', pattern: /ORD-\d+/ }]
    expect(detect('ORD-1 jane@example.com', { types: ['phone'], customPatterns })).toMatchObject([
      { type: 'custom', value: 'ORD-1' },
    ])
    expect(detect('ORD-1 jane@example.com', { types: [], customPatterns })).toHaveLength(1)
  })
})

describe('type filtering', () => {
  const text = 'jane@example.com 4111111111111111 192.168.1.1'

  it('runs every detector by default', () => {
    expect(found(text).map(([type]) => type)).toEqual(['email', 'credit_card', 'ip_address'])
  })

  it('runs only the selected detectors', () => {
    expect(found(text, ['ip_address', 'email']).map(([type]) => type)).toEqual([
      'email',
      'ip_address',
    ])
    expect(found(text, [])).toEqual([])
  })
})

describe('result invariants', () => {
  /**
   * A small deterministic PRNG (mulberry32), so failures reproduce.
   *
   * @param seed - The seed.
   * @returns A function returning floats in [0, 1).
   */
  const prng = (seed: number): (() => number) => {
    let state = seed
    return () => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
  }

  const fragments = [
    'jane@example.com',
    '4111 1111 1111 1111',
    '+44 20 7946 0958',
    '123-45-6789',
    'DE89 3704 0044 0532 0130 00',
    '10.0.0.1',
    '2001:db8::1',
    JWT,
    'AKIA' + 'IOSFODNN7EXAMPLE',
    'phone',
    'ssn',
    'hello',
    ' ',
    '-',
    '.',
    ':',
    '@',
    '1',
    '12',
    'eyJ',
    '(',
    ')',
    '+',
    '\n',
  ]

  it('returns sorted, non-overlapping matches whose value is the input slice', () => {
    const random = prng(20261217)
    for (let round = 0; round < 300; round++) {
      let text = ''
      const pieces = 2 + Math.floor(random() * 12)
      for (let i = 0; i < pieces; i++) text += fragments[Math.floor(random() * fragments.length)]
      const matches: PiiMatch[] = detect(text, {
        customPatterns: [{ label: 'digits', pattern: /\d{2,4}/ }],
      })
      let previousEnd = 0
      for (const match of matches) {
        expect(match.start).toBeGreaterThanOrEqual(previousEnd)
        expect(match.end).toBeGreaterThan(match.start)
        expect(text.slice(match.start, match.end)).toBe(match.value)
        expect(match.confidence).toBeGreaterThan(0)
        expect(match.confidence).toBeLessThanOrEqual(1)
        previousEnd = match.end
      }
    }
  })

  it('returns an empty list for empty or PII-free text', () => {
    expect(detect('')).toEqual([])
    expect(detect('The quick brown fox jumps over the lazy dog.')).toEqual([])
  })
})
