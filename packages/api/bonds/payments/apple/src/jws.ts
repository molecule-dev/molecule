/**
 * Minimal JWS (RFC 7515) compact-serialization verifier for ES256-signed
 * payloads carrying an `x5c` (RFC 7517 §4.7) certificate chain — the scheme
 * Apple uses for App Store Server Notifications V2 (and the App Store Server
 * API's `signedTransactionInfo` / `signedRenewalInfo`).
 *
 * @remarks
 * Uses ONLY Node's built-in `node:crypto` (no new dependency): `X509Certificate`
 * for the certificate-chain signature checks and `crypto.verify` (with
 * `dsaEncoding: 'ieee-p1363'`, the raw R‖S format JWS ES256 signatures use,
 * as opposed to `crypto.sign`'s DER default) for the JWS payload signature
 * itself.
 *
 * @module
 */

import { verify as cryptoVerify, X509Certificate } from 'node:crypto'

import { requireSigningUsage } from './certificateExtensions.js'

const APPLE_LEAF_PURPOSE = '2a864886f76364060b01'
const APPLE_ISSUER_PURPOSE = '2a864886f76364060201'

/**
 * Decodes and cryptographically verifies a compact-serialization JWS whose
 * header carries an `x5c` certificate chain, per RFC 7515 + RFC 7517 §4.7.
 *
 * FAILS CLOSED — throws (never silently returns unverified data) when:
 * - the JWS isn't well-formed (not exactly 3 `.`-separated parts, bad base64/JSON)
 * - the header `alg` isn't `ES256` (the only algorithm Apple uses for this
 *   scheme — refusing every other value blocks an "alg confusion" downgrade)
 * - the `x5c` chain is missing or empty
 * - any certificate in the chain is expired or not yet valid
 * - the chain's signatures don't actually chain (`x5c[i]` must verify against
 *   `x5c[i + 1]`'s public key — a signature check, not just a name match)
 * - the chain doesn't terminate at `trustedRootDER` (the last `x5c` entry must
 *   either equal the trusted root byte-for-byte, or be signed by it)
 * - the JWS signature itself doesn't verify against the leaf certificate's
 *   public key
 *
 * A forged payload cannot produce an `x5c` chain that both (a) has internally
 * consistent signatures and (b) terminates at the hardcoded trusted root — an
 * attacker does not hold Apple's root/intermediate private keys, so every
 * check above is load-bearing, not defense-in-depth theater.
 *
 * @param compactJWS - The `header.payload.signature` JWS compact string.
 * @param trustedRootDER - The DER bytes of the CA the chain must terminate at
 *   (e.g. `APPLE_ROOT_CA_G3_DER` from `./appleRootCertificate.js`).
 * @returns The decoded JSON payload — ONLY returned once every check above passes.
 * @throws {Error} With a specific, actionable reason for the FIRST check that fails.
 */
export const decodeAndVerifyJWS = (
  compactJWS: string,
  trustedRootDER: Buffer,
): Record<string, unknown> => {
  const parts = compactJWS.split('.')
  if (parts.length !== 3) {
    throw new Error(`Malformed JWS: expected 3 dot-separated parts, got ${parts.length}.`)
  }
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string]

  const header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8')) as {
    alg?: string
    x5c?: string[]
  }

  if (header.alg !== 'ES256') {
    throw new Error(`Unsupported JWS alg "${String(header.alg)}" — only ES256 is trusted.`)
  }

  if (!Array.isArray(header.x5c) || ![2, 3].includes(header.x5c.length)) {
    throw new Error('JWS header is missing an x5c certificate chain.')
  }

  const chain = header.x5c.map((certB64, i) => {
    try {
      if (typeof certB64 !== 'string' || certB64.length > 16_384) {
        throw new Error('Invalid certificate representation.')
      }
      return new X509Certificate(Buffer.from(certB64, 'base64'))
    } catch (error) {
      throw new Error(`JWS x5c[${i}] is not a valid X.509 certificate.`, { cause: error })
    }
  })

  const trustedRoot = new X509Certificate(trustedRootDER)
  const now = new Date()
  const [leaf, intermediate, suppliedRoot] = chain
  if (!leaf || !intermediate) throw new Error('Missing App Store signing chain.')
  const certificates = [leaf, intermediate, trustedRoot]
  certificates.forEach((cert, i) => {
    if (now < new Date(cert.validFrom) || now > new Date(cert.validTo)) {
      throw new Error(`JWS x5c[${i}] (${cert.subject}) is expired or not yet valid.`)
    }
  })

  if (!leaf.checkIssued(intermediate) || !leaf.verify(intermediate.publicKey)) {
    throw new Error('JWS certificate chain is broken between x5c[0] and x5c[1].')
  }

  if (
    (suppliedRoot && !suppliedRoot.raw.equals(trustedRoot.raw)) ||
    !intermediate.checkIssued(trustedRoot) ||
    !intermediate.verify(trustedRoot.publicKey)
  ) {
    throw new Error(
      'JWS certificate chain does not terminate at the trusted root CA — refusing to trust the payload.',
    )
  }

  requireSigningUsage(leaf, false, APPLE_LEAF_PURPOSE)
  requireSigningUsage(intermediate, true, APPLE_ISSUER_PURPOSE)
  requireSigningUsage(trustedRoot, true)
  if (
    leaf.publicKey.asymmetricKeyType !== 'ec' ||
    leaf.publicKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new Error('The App Store signing certificate must use the P-256 curve.')
  }
  const signingInput = Buffer.from(`${headerB64}.${payloadB64}`)
  const signature = Buffer.from(signatureB64, 'base64url')
  const verified = cryptoVerify(
    'sha256',
    signingInput,
    { key: leaf.publicKey, dsaEncoding: 'ieee-p1363' },
    signature,
  )
  if (!verified) {
    throw new Error('JWS signature does not verify against the leaf certificate public key.')
  }

  return JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >
}
