/**
 * Authenticator data (WebAuthn §6.1) parsing and relying-party checks.
 *
 * Layout: `rpIdHash` (32) ‖ `flags` (1) ‖ `signCount` (4, big-endian) ‖
 * [attested credential data: `aaguid` (16) ‖ `credentialIdLength` (2) ‖
 * `credentialId` ‖ `credentialPublicKey` (COSE, CBOR)] ‖ [extensions (CBOR)].
 *
 * @module
 */

import { createHash, timingSafeEqual } from 'node:crypto'

import { type CborValue, decodeCborItem, isCborMap } from './cbor.js'
import { WebAuthnRejection } from './types.js'

const FLAG_UP = 0x01
const FLAG_UV = 0x04
const FLAG_BE = 0x08
const FLAG_BS = 0x10
const FLAG_AT = 0x40
const FLAG_ED = 0x80

/** WebAuthn caps credential ids at 1023 bytes. */
const MAX_CREDENTIAL_ID_LENGTH = 1023

/**
 * The flags byte of authenticator data, decoded.
 */
export interface AuthenticatorFlags {
  /** UP — a user was present (touched the authenticator). */
  userPresent: boolean
  /** UV — the authenticator verified the user (biometric or PIN). */
  userVerified: boolean
  /** BE — the credential can be backed up (synced) to other devices. */
  backupEligible: boolean
  /** BS — the credential is currently backed up. */
  backedUp: boolean
  /** AT — attested credential data follows the counter. */
  attestedCredentialData: boolean
  /** ED — extension data follows. */
  extensionData: boolean
}

/**
 * The attested credential data of a registration.
 */
export interface AttestedCredentialData {
  /** The authenticator model's AAGUID (all zeros when not disclosed). */
  aaguid: Uint8Array
  /** The new credential's id. */
  credentialId: Uint8Array
  /** The credential public key, CBOR-decoded (a COSE_Key). */
  credentialPublicKey: CborValue
}

/**
 * Parsed authenticator data.
 */
export interface AuthenticatorData {
  /** SHA-256 of the relying-party id the credential is bound to. */
  rpIdHash: Uint8Array
  /** The decoded flags. */
  flags: AuthenticatorFlags
  /** The signature counter. */
  signCount: number
  /** The attested credential data, when the AT flag is set. */
  attestedCredential?: AttestedCredentialData
}

const malformed = (): never => {
  throw new WebAuthnRejection('malformed-authenticator-data')
}

/**
 * Parses authenticator data, refusing truncated input, trailing bytes,
 * credential ids over 1023 bytes, and a BS flag without BE.
 *
 * @param bytes - The raw authenticator data.
 * @returns The parsed structure.
 * @throws {WebAuthnRejection} `malformed-authenticator-data` for any structural fault.
 */
export const parseAuthenticatorData = (bytes: Uint8Array): AuthenticatorData => {
  if (bytes.length < 37) malformed()
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const flagsByte = data[32]
  const flags: AuthenticatorFlags = {
    userPresent: (flagsByte & FLAG_UP) !== 0,
    userVerified: (flagsByte & FLAG_UV) !== 0,
    backupEligible: (flagsByte & FLAG_BE) !== 0,
    backedUp: (flagsByte & FLAG_BS) !== 0,
    attestedCredentialData: (flagsByte & FLAG_AT) !== 0,
    extensionData: (flagsByte & FLAG_ED) !== 0,
  }
  // A credential cannot be backed up unless it is backup-eligible (§6.1.3).
  if (flags.backedUp && !flags.backupEligible) malformed()

  const parsed: AuthenticatorData = {
    rpIdHash: data.subarray(0, 32),
    flags,
    signCount: data.readUInt32BE(33),
  }
  let offset = 37

  if (flags.attestedCredentialData) {
    if (data.length < offset + 18) malformed()
    const aaguid = data.subarray(offset, offset + 16)
    const idLength = data.readUInt16BE(offset + 16)
    offset += 18
    if (idLength === 0 || idLength > MAX_CREDENTIAL_ID_LENGTH) malformed()
    if (data.length < offset + idLength) malformed()
    const credentialId = data.subarray(offset, offset + idLength)
    offset += idLength
    let decoded: { value: CborValue; end: number }
    try {
      decoded = decodeCborItem(data, offset)
    } catch (_error) {
      return malformed()
    }
    offset = decoded.end
    parsed.attestedCredential = { aaguid, credentialId, credentialPublicKey: decoded.value }
  }

  if (flags.extensionData) {
    try {
      const decoded = decodeCborItem(data, offset)
      if (!isCborMap(decoded.value)) malformed()
      offset = decoded.end
    } catch (_error) {
      return malformed()
    }
  }

  if (offset !== data.length) malformed()
  return parsed
}

/**
 * Checks the parts of authenticator data every ceremony requires: the
 * relying-party id hash (constant-time), User Present, and — when required —
 * User Verified.
 *
 * @param authData - The parsed authenticator data.
 * @param expectedRpId - The relying-party id the ceremony was started with.
 * @param requireUserVerification - Whether the UV flag must be set.
 * @throws {WebAuthnRejection} `rp-id-mismatch`, `user-not-present` or `user-not-verified`.
 */
export const checkAuthenticatorData = (
  authData: AuthenticatorData,
  expectedRpId: string,
  requireUserVerification: boolean,
): void => {
  const expectedHash = createHash('sha256').update(expectedRpId, 'utf8').digest()
  if (!timingSafeEqual(authData.rpIdHash, expectedHash)) {
    throw new WebAuthnRejection('rp-id-mismatch')
  }
  if (!authData.flags.userPresent) throw new WebAuthnRejection('user-not-present')
  if (requireUserVerification && !authData.flags.userVerified) {
    throw new WebAuthnRejection('user-not-verified')
  }
}
