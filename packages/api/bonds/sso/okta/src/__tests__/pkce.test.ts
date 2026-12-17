/**
 * Tests for the PKCE and nonce helpers.
 *
 * @module
 */

import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  createCodeChallenge,
  createNonce,
  createPkcePair,
  isCodeChallenge,
  isCodeVerifier,
} from '../pkce.js'

describe('@molecule/api-sso-okta PKCE', () => {
  it('matches the RFC 7636 Appendix B example', () => {
    expect(createCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    )
  })

  it('makes a fresh 43-character verifier and its S256 challenge', () => {
    const pair = createPkcePair()
    const other = createPkcePair()

    expect(pair.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(pair.codeChallenge).toBe(
      createHash('sha256').update(pair.codeVerifier).digest('base64url'),
    )
    expect(isCodeVerifier(pair.codeVerifier)).toBe(true)
    expect(isCodeChallenge(pair.codeChallenge)).toBe(true)
    expect(other.codeVerifier).not.toBe(pair.codeVerifier)
  })

  it.each([
    ['too short', 'a'.repeat(42)],
    ['too long', 'a'.repeat(129)],
    ['a character outside the unreserved set', `${'a'.repeat(42)}+`],
  ])('rejects a verifier that is %s', (_label, verifier) => {
    expect(isCodeVerifier(verifier)).toBe(false)
    expect(() => createCodeChallenge(verifier)).toThrow(TypeError)
  })

  it('accepts the RFC 7636 boundary lengths and characters', () => {
    expect(isCodeVerifier('a'.repeat(43))).toBe(true)
    expect(isCodeVerifier(`${'Az09'.repeat(31)}-._~`)).toBe(true)
    expect(isCodeVerifier(42)).toBe(false)
  })

  it('recognizes only 43-character base64url challenges', () => {
    expect(isCodeChallenge('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')).toBe(true)
    expect(isCodeChallenge('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM=')).toBe(false)
    expect(isCodeChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk.')).toBe(false)
    expect(isCodeChallenge(undefined)).toBe(false)
  })

  it('makes unique 256-bit base64url nonces', () => {
    const nonce = createNonce()

    expect(nonce).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(createNonce()).not.toBe(nonce)
  })
})
