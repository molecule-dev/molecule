/**
 * Hostile-input safety: adversarial strings that make naive PII patterns
 * backtrack quadratically or worse must scan in linear time.
 *
 * Each case is 1 MB of text built to sit right at a pattern's edge (a long
 * run that almost forms an email, card, IBAN, IPv6 address, JWT or key). A
 * quadratic pattern would need minutes on any of them; the budget allows a
 * loaded CI machine plenty of headroom while still failing on super-linear
 * behaviour.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { detect, redact, redactObject } from '../provider.js'

/** Characters per adversarial input. */
const SIZE = 1_000_000

/** Generous wall-clock budget per 1 MB scan, in milliseconds. */
const BUDGET_MS = 3_000

/**
 * Repeats `unit` to roughly {@link SIZE} characters.
 *
 * @param unit - The repeating unit.
 * @returns The adversarial string.
 */
const fill = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length))

const ADVERSARIAL: ReadonlyArray<[string, string]> = [
  ['word run', fill('a')],
  ['digit run', fill('1')],
  ['spaced digits', fill('1 ')],
  ['spaced card-start digits', fill('4 ')],
  ['spaced repeated-digit card candidates', fill('5 5 ')],
  ['grouped card-like run', fill('4111 ')],
  ['hyphenated digits', fill('1-')],
  ['dotted digits', fill('1.')],
  ['near-email local part', `${fill('a.')}@`],
  ['repeated at-signs', fill('a@')],
  ['email with endless domain', `jane@${fill('a')}`],
  ['email with endless labels', `jane@${fill('ab.')}`],
  ['colon run', fill(':')],
  ['hex-colon run', fill('ffff:')],
  ['near-IPv4', fill('255.')],
  ['near-JWT header', `eyJ${fill('a')}`],
  ['repeated JWT starts', fill('eyJ')],
  ['near-JWT segments', fill('eyJa.')],
  ['endless sk- key', `sk-${fill('a1')}`],
  ['repeated key prefixes', fill('sk-ghp_AKIA ')],
  ['repeated plus signs', fill('+1 ')],
  ['parenthesised digits', fill('(1')],
  ['near-IBAN', fill('DE89 ')],
  ['IBAN-like run', `DE89${fill('A')}`],
  ['unterminated PEM headers', fill('-----BEGIN ' + 'PRIVATE KEY-----')],
  ['PEM header then base64', `${'-----BEGIN '}PRIVATE KEY-----\n${fill('QUJD')}`],
  ['repeated Bearer', fill('Bearer ')],
  ['Bearer then endless token', `Bearer ${fill('a1')}`],
  ['repeated Basic auth', fill('Authorization: Basic ')],
  ['phone keyword runs', fill('phone ')],
  ['phone keyword then digits', `phone ${fill('1 ')}`],
  ['ssn keyword runs', fill('ssn 1')],
  ['mixed punctuation', fill('a.1-b:2@c+3(')],
]

describe('linear-time scanning on adversarial input', () => {
  it.each(ADVERSARIAL)('%s scans 1 MB within budget', (_name, text) => {
    const started = performance.now()
    const result = redact(text)
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(BUDGET_MS)
    expect(typeof result.text).toBe('string')
  })

  it('stays linear when the input grows fourfold', () => {
    const unit = 'a.1-b:2@c+3( eyJa. DE89 '
    const time = (size: number): number => {
      const text = unit.repeat(Math.ceil(size / unit.length))
      const started = performance.now()
      detect(text)
      return performance.now() - started
    }
    time(50_000)
    const small = Math.min(time(250_000), time(250_000))
    const large = Math.min(time(1_000_000), time(1_000_000))
    // Linear growth is ~4x; quadratic would be ~16x. Allow noise, fail on super-linear.
    expect(large / Math.max(small, 1)).toBeLessThan(10)
  })
})

describe('large inputs with real PII', () => {
  it('redacts thousands of matches in a long document correctly', () => {
    const line = 'User jane@example.com paid 4111 1111 1111 1111 from 10.0.0.1. '
    const text = line.repeat(10_000)
    const result = redact(text)
    expect(result.redactedCount).toBe(30_000)
    expect(result.text).toBe('User [EMAIL] paid [CREDIT_CARD] from [IP_ADDRESS]. '.repeat(10_000))
  })

  it('redacts a wide object with many colliding PII keys in linear time', () => {
    const input: Record<string, string> = {}
    for (let i = 0; i < 20_000; i++) input[`user${i}@example.com`] = `id ${i}`
    const started = performance.now()
    const output = redactObject(input)
    expect(performance.now() - started).toBeLessThan(BUDGET_MS)
    expect(Object.keys(output)).toHaveLength(20_000)
    expect(output['[EMAIL]']).toBe('id 0')
    expect(output['[EMAIL]_20000']).toBe('id 19999')
  })
})
