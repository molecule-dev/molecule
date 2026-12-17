/**
 * `clientDataJSON` (WebAuthn §5.8.1) parsing and checks.
 *
 * @module
 */

import { createHash, timingSafeEqual } from 'node:crypto'

import { fromBase64Url } from './base64url.js'
import { WebAuthnRejection } from './types.js'

const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Checks a response's `clientDataJSON` against the ceremony: its `type`, its
 * challenge (compared in constant time) and its origin (exact match).
 * Cross-origin (iframe) ceremonies and Token Binding are refused.
 *
 * @param encoded - The response's `clientDataJSON` (base64url).
 * @param expectedType - `'webauthn.create'` or `'webauthn.get'`.
 * @param expectedChallenge - The stored challenge bytes.
 * @param expectedOrigins - The allowed origins.
 * @returns The raw `clientDataJSON` bytes (their SHA-256 is part of what the
 *   authenticator signs).
 * @throws {WebAuthnRejection} `malformed-response`, `malformed-client-data`,
 *   `type-mismatch`, `challenge-mismatch`, `origin-mismatch`,
 *   `cross-origin-not-allowed` or `token-binding-unsupported`.
 */
export const checkClientData = (
  encoded: unknown,
  expectedType: 'webauthn.create' | 'webauthn.get',
  expectedChallenge: Uint8Array,
  expectedOrigins: readonly string[],
): Buffer => {
  const raw = fromBase64Url(encoded)
  if (!raw || raw.length === 0) throw new WebAuthnRejection('malformed-response')

  let parsed: unknown
  try {
    parsed = JSON.parse(UTF8.decode(raw))
  } catch (_error) {
    throw new WebAuthnRejection('malformed-client-data')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new WebAuthnRejection('malformed-client-data')
  }
  const clientData = parsed as Record<string, unknown>
  const { type, challenge, origin, crossOrigin, tokenBinding } = clientData
  if (typeof type !== 'string' || typeof challenge !== 'string' || typeof origin !== 'string') {
    throw new WebAuthnRejection('malformed-client-data')
  }

  if (type !== expectedType) throw new WebAuthnRejection('type-mismatch')

  // Hash both sides so the comparison is constant-time whatever the lengths.
  const signedChallenge = fromBase64Url(challenge)
  const signedDigest = createHash('sha256')
    .update(signedChallenge ?? Buffer.from(challenge, 'utf8'))
    .digest()
  const expectedDigest = createHash('sha256').update(expectedChallenge).digest()
  if (!signedChallenge || !timingSafeEqual(signedDigest, expectedDigest)) {
    throw new WebAuthnRejection('challenge-mismatch')
  }

  if (!expectedOrigins.includes(origin)) throw new WebAuthnRejection('origin-mismatch')

  if (crossOrigin !== undefined && crossOrigin !== false) {
    throw new WebAuthnRejection('cross-origin-not-allowed')
  }

  if (tokenBinding !== undefined) {
    if (typeof tokenBinding !== 'object' || tokenBinding === null) {
      throw new WebAuthnRejection('malformed-client-data')
    }
    if ((tokenBinding as Record<string, unknown>).status === 'present') {
      throw new WebAuthnRejection('token-binding-unsupported')
    }
  }

  return raw
}
