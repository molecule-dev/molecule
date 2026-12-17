/**
 * Types for the WebAuthn passkey provider.
 *
 * @module
 */

/**
 * COSE algorithm identifiers this provider accepts: `-7` (ES256, ECDSA P-256
 * with SHA-256), `-257` (RS256, RSASSA-PKCS1-v1_5 with SHA-256) and `-8`
 * (EdDSA with Ed25519).
 */
export type WebAuthnAlgorithm = -7 | -257 | -8

/**
 * Every `reason` code `verifyRegistration()` / `verifyAuthentication()`
 * resolve with when `verified` is `false`. Each one names the check that
 * failed; log it and show the user a plain "please try again".
 */
export const WEBAUTHN_FAILURE_REASONS = [
  /** The posted body is not a WebAuthn response (missing fields, bad base64url, wrong `type`). */
  'malformed-response',
  /** The credential id disagrees between `id`, `rawId`, the authenticator data or the stored record. */
  'credential-id-mismatch',
  /** `clientDataJSON` is not a JSON object with `type`, `challenge` and `origin`. */
  'malformed-client-data',
  /** `clientDataJSON.type` is not `webauthn.create` (registration) / `webauthn.get` (sign-in). */
  'type-mismatch',
  /** The browser signed a different challenge than the one stored for this ceremony. */
  'challenge-mismatch',
  /** The ceremony ran on an origin that is not one of the expected origins. */
  'origin-mismatch',
  /** The ceremony ran in a cross-origin iframe, which this provider does not accept. */
  'cross-origin-not-allowed',
  /** The client reports Token Binding in use, which this provider never negotiates. */
  'token-binding-unsupported',
  /** The authenticator data is truncated, has trailing bytes, or has inconsistent flags. */
  'malformed-authenticator-data',
  /** The authenticator data is bound to a different relying-party id. */
  'rp-id-mismatch',
  /** The User Present flag is not set. */
  'user-not-present',
  /** User verification was required but the User Verified flag is not set. */
  'user-not-verified',
  /** A registration response carries no attested credential data. */
  'missing-credential-data',
  /** `attestationObject` is not valid CBOR with `fmt`, `attStmt` and `authData`. */
  'malformed-attestation',
  /** The attestation statement format is neither `none` nor `packed`. */
  'unsupported-attestation-format',
  /** The attestation statement does not verify. */
  'attestation-invalid',
  /** The credential key uses an algorithm other than ES256, RS256 or EdDSA. */
  'unsupported-algorithm',
  /** The credential key is malformed (a point off the curve, a short RSA modulus, …). */
  'malformed-public-key',
  /** The assertion signature does not verify with the stored public key. */
  'signature-invalid',
  /** The signature counter did not increase — a replayed response or a cloned authenticator. */
  'counter-not-increased',
] as const

/**
 * A `reason` code from {@link WEBAUTHN_FAILURE_REASONS}.
 */
export type WebAuthnFailureReason = (typeof WEBAUTHN_FAILURE_REASONS)[number]

/**
 * Thrown inside the provider when the browser's response fails a check; the
 * public `verify*` functions catch it and resolve `{ verified: false, reason }`.
 * It never escapes a `verify*` call.
 */
export class WebAuthnRejection extends Error {
  /** The failed check. */
  readonly reason: WebAuthnFailureReason

  /**
   * Creates a rejection for one failed check.
   *
   * @param reason - The failed check.
   */
  constructor(reason: WebAuthnFailureReason) {
    super(`WebAuthn response rejected: ${reason}`)
    this.name = 'WebAuthnRejection'
    this.reason = reason
  }
}
