/**
 * Attestation statement checks for the `none` and `packed` formats
 * (WebAuthn §8.2, §8.7).
 *
 * Registration options ask for `attestation: 'none'`, so browsers normally
 * send `none`; an authenticator doing self attestation sends `packed` without
 * a certificate. A `packed` statement WITH a certificate chain has its
 * signature and leaf certificate checked, but the chain is not traced to a
 * vendor root: this provider makes no claim about the authenticator's make
 * or model, only that the response is internally consistent.
 *
 * @module
 */

import { X509Certificate } from 'node:crypto'

import type { CborMap, CborValue } from './cbor.js'
import { algorithmOfKey, type CredentialPublicKey, verifySignature } from './cose.js'
import { WebAuthnRejection } from './types.js'

/** The attestation statement formats this provider verifies. */
export const SUPPORTED_ATTESTATION_FORMATS = ['none', 'packed'] as const

const invalid = (): never => {
  throw new WebAuthnRejection('attestation-invalid')
}

const verifyPackedCertificate = (
  x5c: CborValue,
  alg: number,
  signed: Uint8Array,
  sig: Uint8Array,
): void => {
  if (!Array.isArray(x5c) || x5c.length === 0) return invalid()
  const leaf = x5c[0]
  if (!(leaf instanceof Uint8Array)) return invalid()
  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(leaf)
  } catch (_error) {
    return invalid()
  }
  // §8.2.1: the attestation certificate is an end-entity certificate whose
  // subject OU is "Authenticator Attestation".
  if (certificate.ca || !/(^|\n)OU=Authenticator Attestation(\n|$)/.test(certificate.subject)) {
    invalid()
  }
  const certificateAlgorithm = algorithmOfKey(certificate.publicKey)
  if (certificateAlgorithm === undefined || certificateAlgorithm !== alg) return invalid()
  if (!verifySignature(certificateAlgorithm, certificate.publicKey, signed, sig)) invalid()
}

/**
 * Verifies an attestation statement over `authData ‖ SHA-256(clientDataJSON)`.
 *
 * @param fmt - The statement format.
 * @param attStmt - The decoded statement.
 * @param authData - The raw authenticator data.
 * @param clientDataHash - SHA-256 of the raw `clientDataJSON`.
 * @param credentialKey - The new credential's public key.
 * @throws {WebAuthnRejection} `unsupported-attestation-format` or `attestation-invalid`.
 */
export const verifyAttestationStatement = (
  fmt: string,
  attStmt: CborMap,
  authData: Uint8Array,
  clientDataHash: Uint8Array,
  credentialKey: CredentialPublicKey,
): void => {
  if (fmt === 'none') {
    if (attStmt.size !== 0) invalid()
    return
  }
  if (fmt !== 'packed') throw new WebAuthnRejection('unsupported-attestation-format')

  const alg = attStmt.get('alg')
  const sig = attStmt.get('sig')
  if (typeof alg !== 'number' || !(sig instanceof Uint8Array) || sig.length === 0) {
    return invalid()
  }
  const signed = Buffer.concat([authData, clientDataHash])
  const x5c = attStmt.get('x5c')

  if (x5c !== undefined) {
    verifyPackedCertificate(x5c, alg, signed, sig)
    return
  }

  // Self attestation: signed by the credential's own private key.
  if (alg !== credentialKey.algorithm) invalid()
  if (!verifySignature(credentialKey.algorithm, credentialKey.key, signed, sig)) invalid()
}
