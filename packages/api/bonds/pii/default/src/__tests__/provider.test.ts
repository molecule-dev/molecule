/**
 * Tests for the provider surface: bonding through the real `@molecule/api-pii`
 * core, option validation, secrets registration, and the documented examples.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  detectPii,
  type PiiEntityType,
  type PiiRedactMode,
  redactPii,
  redactPiiObject,
  requireProvider,
  setProvider,
} from '@molecule/api-pii'
import { getSecretDefinition } from '@molecule/api-secrets'

import * as barrel from '../index.js'
import { detect, provider, redact, redactObject } from '../provider.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('bonding through @molecule/api-pii', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
    setProvider(provider)
  })

  it('serves the core helpers', () => {
    expect(requireProvider()).toBe(provider)
    expect(detectPii('jane@example.com')).toMatchObject([
      { type: 'email', value: 'jane@example.com' },
    ])
    expect(redactPii('jane@example.com').text).toBe('[EMAIL]')
    expect(redactPiiObject({ password: 'x', email: 'jane@example.com' })).toEqual({
      password: '[REDACTED]',
      email: '[EMAIL]',
    })
  })

  it('produces the core documentation examples exactly', () => {
    expect(redactPii('Refund jane@example.com, card 4111 1111 1111 1111')).toMatchObject({
      text: 'Refund [EMAIL], card [CREDIT_CARD]',
      redactedCount: 2,
    })
    expect(
      redactPii('Card 4111-1111-1111-1111', {
        types: ['credit_card'],
        mode: 'mask',
        preserveLast: 4,
      }).text,
    ).toBe('Card ****-****-****-1111')
    expect(
      redactPiiObject({
        email: 'jane@example.com',
        password: 'hunter2',
        note: 'call +1 212 555 0100',
      }),
    ).toEqual({ email: '[EMAIL]', password: '[REDACTED]', note: 'call [PHONE]' })
    const key = 'sk-' + 'proj-a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6'
    expect(
      detectPii(`Server 203.0.113.7 rejected ${key}`, { types: ['ip_address', 'api_key'] }).map(
        (match) => [match.type, match.value],
      ),
    ).toEqual([
      ['ip_address', '203.0.113.7'],
      ['api_key', key],
    ])
  })

  it('produces the bond documentation examples exactly', () => {
    expect(redactPii('Customer jane@example.com paid with 4111 1111 1111 1111').text).toBe(
      'Customer [EMAIL] paid with [CREDIT_CARD]',
    )
    expect(
      redactPii('Ticket for EMP-004211', {
        customPatterns: [{ label: 'employee_id', pattern: /\bEMP-\d{6}\b/ }],
      }).text,
    ).toBe('Ticket for [EMPLOYEE_ID]')
    vi.stubEnv('PII_HASH_SALT', 'documentation-salt-0123456789')
    const hashed = redactPii('jane@example.com', { mode: 'hash' }).text
    expect(hashed).toMatch(/^\[EMAIL:[0-9a-f]{16}\]$/)
    expect(redactPii('JANE@example.com', { mode: 'hash' }).text).toBe(hashed)
    expect(
      redactPiiObject(
        { user: { email: 'jane@example.com', phone: '2125550100', password: 'hunter2' } },
        { sensitiveKeys: ['dateOfBirth'] },
      ),
    ).toEqual({ user: { email: '[EMAIL]', phone: '[PHONE]', password: '[REDACTED]' } })
    expect(redactPiiObject({ mobile: 2125550100 })).toEqual({ mobile: '[PHONE]' })
  })
})

describe('option validation', () => {
  it('rejects non-string text', () => {
    expect(() => detect(undefined as unknown as string)).toThrow(
      /detect\(\) expects a string, got undefined/,
    )
    expect(() => redact(null as unknown as string)).toThrow(/redact\(\) expects a string, got null/)
    expect(() => redact(42 as unknown as string)).toThrow(TypeError)
  })

  it('rejects an unknown entity type instead of silently detecting less', () => {
    expect(() => detect('x', { types: ['credit-card' as PiiEntityType] })).toThrow(
      /Unknown PII entity type "credit-card"\. Use one of: email, phone, ssn, credit_card/,
    )
    expect(() => redact('x', { types: 'email' as unknown as PiiEntityType[] })).toThrow(TypeError)
  })

  it('rejects an unknown mode', () => {
    expect(() => redact('x', { mode: 'blur' as PiiRedactMode })).toThrow(
      /Unknown PII redaction mode "blur"\. Use one of: mask, placeholder, hash, remove/,
    )
  })

  it('rejects a negative or fractional preserveLast', () => {
    expect(() => redact('x', { mode: 'mask', preserveLast: -1 })).toThrow(RangeError)
    expect(() => redact('x', { mode: 'mask', preserveLast: 1.5 })).toThrow(RangeError)
    expect(() => redact('x', { mode: 'mask', preserveLast: Number.NaN })).toThrow(RangeError)
  })

  it('rejects malformed custom patterns', () => {
    expect(() => detect('x', { customPatterns: [{ label: '', pattern: /x/ }] })).toThrow(
      /customPatterns\[0\] must be \{ label: non-empty string, pattern: RegExp \}/,
    )
    expect(() =>
      detect('x', { customPatterns: [{ label: 'a', pattern: 'x' as unknown as RegExp }] }),
    ).toThrow(TypeError)
    expect(() =>
      detect('x', { customPatterns: [null as unknown as { label: string; pattern: RegExp }] }),
    ).toThrow(TypeError)
    expect(() =>
      detect('x', { customPatterns: {} as unknown as Array<{ label: string; pattern: RegExp }> }),
    ).toThrow(TypeError)
  })

  it('validates options before scanning, even for empty text', () => {
    expect(() => redact('', { mode: 'blur' as PiiRedactMode })).toThrow(TypeError)
    expect(() => redactObject({}, { types: ['nope' as PiiEntityType] })).toThrow(TypeError)
  })

  it('treats null options like omitted options', () => {
    expect(redact('jane@example.com', null as unknown as undefined).text).toBe('[EMAIL]')
  })
})

describe('package surface', () => {
  it('registers PII_HASH_SALT as an optional secret', () => {
    expect(getSecretDefinition('PII_HASH_SALT')).toMatchObject({
      key: 'PII_HASH_SALT',
      required: false,
      pattern: '^.{16,}$',
    })
  })

  it('exports the provider, its methods and helpers from the barrel', () => {
    expect(barrel.provider).toBe(provider)
    expect(barrel.provider).toEqual({ detect, redact, redactObject })
    expect(barrel.isValidLuhn('4111111111111111')).toBe(true)
    expect(barrel.isValidIban('DE89370400440532013000')).toBe(true)
    expect(barrel.DEFAULT_SENSITIVE_KEYS).toContain('password')
    expect(barrel.PLACEHOLDER_TAGS.credit_card).toBe('CREDIT_CARD')
    expect(barrel.SENSITIVE_PLACEHOLDER).toBe('[REDACTED]')
    expect(barrel.CIRCULAR).toBe('[Circular]')
    expect(barrel.PII_HASH_SALT_KEY).toBe('PII_HASH_SALT')
  })
})
