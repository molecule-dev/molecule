/**
 * Tests for the PII bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as pii from '../index.js'
import {
  BOND_TYPE,
  detectPii,
  getProvider,
  hasProvider,
  redactPii,
  redactPiiObject,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { PiiMatch, PiiProvider, PiiRedactResult } from '../types.js'
import { PII_ENTITY_TYPES, PII_REDACT_MODES } from '../types.js'

const emailMatch: PiiMatch = {
  type: 'email',
  start: 6,
  end: 22,
  value: 'jane@example.com',
  confidence: 0.95,
}

const redacted: PiiRedactResult = {
  text: 'Email [EMAIL]',
  matches: [{ type: 'email', start: 6, end: 22, confidence: 0.95, replacement: '[EMAIL]' }],
  redactedCount: 1,
}

const createMockProvider = (): PiiProvider => ({
  detect: vi.fn<PiiProvider['detect']>().mockReturnValue([emailMatch]),
  redact: vi.fn<PiiProvider['redact']>().mockReturnValue(redacted),
  redactObject: vi.fn(<T>(value: T): T => value),
})

describe('@molecule/api-pii provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'pii' bond type", () => {
    expect(BOND_TYPE).toBe('pii')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the pii bond', () => {
      expect(() => requireProvider()).toThrow(/pii/)
    })

    it('detectPii, redactPii and redactPiiObject throw instead of passing raw text through', () => {
      expect(() => detectPii('jane@example.com')).toThrow(/pii/)
      expect(() => redactPii('jane@example.com')).toThrow(/pii/)
      expect(() => redactPiiObject({ email: 'jane@example.com' })).toThrow(/pii/)
    })

    it('validateBonds reports the missing pii bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*pii/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('detectPii delegates text and options to the provider', () => {
      const provider = createMockProvider()
      setProvider(provider)
      const options = { types: ['email' as const] }

      expect(detectPii('Email jane@example.com', options)).toEqual([emailMatch])
      expect(provider.detect).toHaveBeenCalledWith('Email jane@example.com', options)
    })

    it('redactPii delegates text and options to the provider', () => {
      const provider = createMockProvider()
      setProvider(provider)
      const options = { mode: 'placeholder' as const }

      expect(redactPii('Email jane@example.com', options)).toBe(redacted)
      expect(provider.redact).toHaveBeenCalledWith('Email jane@example.com', options)
    })

    it('redactPiiObject delegates value and options to the provider', () => {
      const provider = createMockProvider()
      setProvider(provider)
      const value = { email: 'jane@example.com' }
      const options = { sensitiveKeys: ['dob'] }

      expect(redactPiiObject(value, options)).toBe(value)
      expect(provider.redactObject).toHaveBeenCalledWith(value, options)
    })

    it('a later setProvider replaces the earlier provider', () => {
      const first = createMockProvider()
      const second = createMockProvider()
      setProvider(first)
      setProvider(second)

      redactPii('x')
      expect(first.redact).not.toHaveBeenCalled()
      expect(second.redact).toHaveBeenCalledWith('x', undefined)
    })
  })

  it('lists every entity type and redaction mode', () => {
    expect(PII_ENTITY_TYPES).toEqual([
      'email',
      'phone',
      'ssn',
      'credit_card',
      'iban',
      'ip_address',
      'api_key',
      'jwt',
      'custom',
    ])
    expect(PII_REDACT_MODES).toEqual(['mask', 'placeholder', 'hash', 'remove'])
  })

  it('the barrel re-exports the accessors and constants', () => {
    expect(pii.setProvider).toBe(setProvider)
    expect(pii.getProvider).toBe(getProvider)
    expect(pii.hasProvider).toBe(hasProvider)
    expect(pii.requireProvider).toBe(requireProvider)
    expect(pii.detectPii).toBe(detectPii)
    expect(pii.redactPii).toBe(redactPii)
    expect(pii.redactPiiObject).toBe(redactPiiObject)
    expect(pii.BOND_TYPE).toBe('pii')
    expect(pii.PII_ENTITY_TYPES).toBe(PII_ENTITY_TYPES)
  })
})
