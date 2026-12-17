/**
 * COSE public keys (RFC 9053) → Node `KeyObject`s, and signature checks for
 * the three algorithms this provider accepts: ES256 (`-7`), RS256 (`-257`)
 * and EdDSA/Ed25519 (`-8`).
 *
 * @module
 */

import { constants, createPublicKey, type KeyObject, verify, type webcrypto } from 'node:crypto'

import { toBase64Url } from './base64url.js'
import { type CborValue, decodeCbor, isCborMap } from './cbor.js'
import { type WebAuthnAlgorithm, WebAuthnRejection } from './types.js'

/** ES256: ECDSA over P-256 with SHA-256. */
export const COSE_ALG_ES256 = -7
/** RS256: RSASSA-PKCS1-v1_5 with SHA-256. */
export const COSE_ALG_RS256 = -257
/** EdDSA (Ed25519). */
export const COSE_ALG_EDDSA = -8

/** The algorithms, in the order registration options offer them. */
export const SUPPORTED_ALGORITHMS: readonly WebAuthnAlgorithm[] = [
  COSE_ALG_ES256,
  COSE_ALG_EDDSA,
  COSE_ALG_RS256,
]

/** The smallest RSA modulus accepted, in bits. */
export const MIN_RSA_MODULUS_BITS = 2048

const COSE_KTY = 1
const COSE_ALG = 3
const KTY_OKP = 1
const KTY_EC2 = 2
const KTY_RSA = 3
const CRV_P256 = 1
const CRV_ED25519 = 6

/**
 * A credential public key ready to verify signatures.
 */
export interface CredentialPublicKey {
  /** The key's COSE algorithm. */
  algorithm: WebAuthnAlgorithm
  /** The key as a Node `KeyObject`. */
  key: KeyObject
}

/**
 * Narrows a COSE algorithm identifier to one this provider supports.
 *
 * @param value - A decoded value.
 * @returns `true` when the value is `-7`, `-257` or `-8`.
 */
export const isSupportedAlgorithm = (value: unknown): value is WebAuthnAlgorithm =>
  value === COSE_ALG_ES256 || value === COSE_ALG_RS256 || value === COSE_ALG_EDDSA

const bytesOf = (value: CborValue, length?: number): Uint8Array => {
  if (!(value instanceof Uint8Array) || value.length === 0) {
    throw new WebAuthnRejection('malformed-public-key')
  }
  if (length !== undefined && value.length !== length) {
    throw new WebAuthnRejection('malformed-public-key')
  }
  return value
}

const importJwk = (jwk: webcrypto.JsonWebKey): KeyObject => {
  try {
    return createPublicKey({ key: jwk, format: 'jwk' })
  } catch (_error) {
    // Node refuses a point that is not on the curve, or a malformed modulus.
    throw new WebAuthnRejection('malformed-public-key')
  }
}

const rsaModulusBits = (key: KeyObject): number => key.asymmetricKeyDetails?.modulusLength ?? 0

/**
 * Decodes a COSE_Key (already CBOR-decoded) into a verification key.
 *
 * @param cose - The decoded COSE_Key map.
 * @returns The key and its algorithm.
 * @throws {WebAuthnRejection} `unsupported-algorithm` for any algorithm but
 *   ES256, RS256 and EdDSA; `malformed-public-key` for a malformed key.
 */
export const coseToPublicKey = (cose: CborValue): CredentialPublicKey => {
  if (!isCborMap(cose)) throw new WebAuthnRejection('malformed-public-key')
  const kty = cose.get(COSE_KTY)
  const alg = cose.get(COSE_ALG)
  if (typeof kty !== 'number' || typeof alg !== 'number') {
    throw new WebAuthnRejection('malformed-public-key')
  }
  if (!isSupportedAlgorithm(alg)) throw new WebAuthnRejection('unsupported-algorithm')

  if (alg === COSE_ALG_ES256) {
    if (kty !== KTY_EC2 || cose.get(-1) !== CRV_P256) {
      throw new WebAuthnRejection('malformed-public-key')
    }
    const key = importJwk({
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(bytesOf(cose.get(-2), 32)),
      y: toBase64Url(bytesOf(cose.get(-3), 32)),
    })
    return { algorithm: alg, key }
  }

  if (alg === COSE_ALG_RS256) {
    if (kty !== KTY_RSA) throw new WebAuthnRejection('malformed-public-key')
    const key = importJwk({
      kty: 'RSA',
      n: toBase64Url(bytesOf(cose.get(-1))),
      e: toBase64Url(bytesOf(cose.get(-2))),
    })
    if (rsaModulusBits(key) < MIN_RSA_MODULUS_BITS) {
      throw new WebAuthnRejection('malformed-public-key')
    }
    return { algorithm: alg, key }
  }

  if (kty !== KTY_OKP || cose.get(-1) !== CRV_ED25519) {
    throw new WebAuthnRejection('malformed-public-key')
  }
  const key = importJwk({ kty: 'OKP', crv: 'Ed25519', x: toBase64Url(bytesOf(cose.get(-2), 32)) })
  return { algorithm: alg, key }
}

/**
 * Names the algorithm a Node key object can verify, if it is one this
 * provider supports (P-256 EC → ES256, RSA ≥ 2048 bits → RS256, Ed25519 → EdDSA).
 *
 * @param key - A public key object.
 * @returns The algorithm, or `undefined` for any other key type.
 */
export const algorithmOfKey = (key: KeyObject): WebAuthnAlgorithm | undefined => {
  if (key.asymmetricKeyType === 'ec') {
    return key.asymmetricKeyDetails?.namedCurve === 'prime256v1' ? COSE_ALG_ES256 : undefined
  }
  if (key.asymmetricKeyType === 'rsa') {
    return rsaModulusBits(key) >= MIN_RSA_MODULUS_BITS ? COSE_ALG_RS256 : undefined
  }
  if (key.asymmetricKeyType === 'ed25519') return COSE_ALG_EDDSA
  return undefined
}

/**
 * Exports a public key as DER `SubjectPublicKeyInfo`, base64url — the
 * format credential records store.
 *
 * @param key - The public key.
 * @returns The base64url SPKI.
 */
export const exportSpki = (key: KeyObject): string =>
  toBase64Url(key.export({ format: 'der', type: 'spki' }))

/**
 * Imports a stored public key: DER `SubjectPublicKeyInfo` (what this provider
 * stores) or a CBOR COSE_Key (what some other libraries store).
 *
 * @param bytes - The decoded `publicKey` bytes of a credential record.
 * @returns The key and its algorithm, or `undefined` when the bytes are
 *   neither a supported SPKI key nor a supported COSE key.
 */
export const importStoredPublicKey = (bytes: Uint8Array): CredentialPublicKey | undefined => {
  try {
    const key = createPublicKey({ key: Buffer.from(bytes), format: 'der', type: 'spki' })
    const algorithm = algorithmOfKey(key)
    return algorithm === undefined ? undefined : { algorithm, key }
  } catch (_error) {
    // Not SPKI DER — try a COSE_Key below.
  }
  try {
    return coseToPublicKey(decodeCbor(bytes))
  } catch (_error) {
    return undefined
  }
}

/**
 * Verifies a WebAuthn signature (ES256 signatures are ASN.1 DER, as
 * authenticators produce them).
 *
 * @param algorithm - The key's algorithm.
 * @param key - The public key.
 * @param data - The signed bytes.
 * @param signature - The signature bytes.
 * @returns `true` only when the signature is valid; `false` for any
 *   malformed or wrong signature.
 */
export const verifySignature = (
  algorithm: WebAuthnAlgorithm,
  key: KeyObject,
  data: Uint8Array,
  signature: Uint8Array,
): boolean => {
  try {
    if (algorithm === COSE_ALG_ES256) {
      return verify('sha256', data, { key, dsaEncoding: 'der' }, signature)
    }
    if (algorithm === COSE_ALG_RS256) {
      return verify('sha256', data, { key, padding: constants.RSA_PKCS1_PADDING }, signature)
    }
    return verify(null, data, key, signature)
  } catch (_error) {
    // A signature Node cannot even parse is simply not a valid signature.
    return false
  }
}
