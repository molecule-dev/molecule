/**
 * Zero-dependency WebAuthn passkey provider for molecule.dev.
 *
 * Implements `@molecule/api-passkeys` on Node's built-in `node:crypto`:
 * ceremony options in the browser's JSON format, and strict verification of
 * registration and sign-in responses for ES256 (P-256), RS256 (RSA ≥ 2048
 * bits) and EdDSA (Ed25519) passkeys.
 *
 * @see https://www.w3.org/TR/webauthn-3/
 *
 * @example
 * ```typescript
 * import {
 *   generateAuthenticationOptions,
 *   setProvider,
 *   verifyAuthentication,
 * } from '@molecule/api-passkeys'
 * import { getRpConfig, provider } from '@molecule/api-passkeys-webauthn'
 *
 * // Bond once at startup. Relying-party settings come from PASSKEYS_ORIGINS
 * // (or APP_ORIGIN), PASSKEYS_RP_ID and PASSKEYS_RP_NAME, read on each call.
 * setProvider(provider)
 *
 * const { rpId, expectedOrigins } = getRpConfig()
 * const { challenge, options } = await generateAuthenticationOptions({ rpId })
 * // ...store `challenge` server-side, send `options` to the browser, then:
 * const result = await verifyAuthentication({
 *   response: requestBody, // credential.toJSON() from navigator.credentials.get()
 *   credential: storedRecord, // looked up by requestBody.id
 *   expectedChallenge: challenge,
 *   expectedOrigin: expectedOrigins,
 *   expectedRpId: rpId,
 * })
 * if (result.verified) await saveCounter(storedRecord.id, result.newCounter)
 * ```
 *
 * @remarks
 * - **Zero third-party code.** Every check runs on `node:crypto`: a strict
 *   CBOR decoder for `attestationObject`, a COSE key decoder (ES256 `-7`,
 *   RS256 `-257`, EdDSA `-8`; anything else resolves
 *   `unsupported-algorithm`), and `crypto.verify()` for signatures.
 * - **What is checked.** `clientDataJSON` type, challenge (constant-time)
 *   and exact origin; no cross-origin iframe; the authenticator data's rpId
 *   hash (constant-time), User Present always, User Verified when
 *   `requireUserVerification` is `true`; the credential id in `id`, `rawId`
 *   and the authenticator data; the signature over `authenticatorData ‖
 *   SHA-256(clientDataJSON)`; and the signature counter, which must increase
 *   whenever either the stored or the new counter is non-zero (`0` → `0` is
 *   normal for synced passkeys).
 * - **Attestation.** Options ask for `attestation: 'none'`. `none` and
 *   `packed` statements are verified (self attestation, or a leaf
 *   certificate's signature); the certificate chain is not traced to a
 *   vendor root, so a result says nothing about the authenticator's make.
 *   Other formats resolve `unsupported-attestation-format`.
 * - **Failure codes** are listed in `WEBAUTHN_FAILURE_REASONS`. A bad
 *   response resolves `{ verified: false, reason }`; an argument that cannot
 *   be right (an empty challenge, a non-domain rpId, an origin with a path)
 *   or an unusable stored record THROWS after reporting through
 *   `trackBondFailure` — fix the server code or data, never retry it as a
 *   wrong passkey.
 * - **Stored records.** `verifyRegistration()` returns `publicKey` as
 *   base64url DER SPKI; `verifyAuthentication()` also accepts a base64url
 *   COSE key for records migrated from another library.
 * - **`getRpConfig()`** reads `PASSKEYS_ORIGINS` (comma-separated, defaults
 *   to `APP_ORIGIN`), `PASSKEYS_RP_ID` (defaults to the first origin's host)
 *   and `PASSKEYS_RP_NAME` (defaults to the rpId) on every call, and throws a
 *   `config.notConfigured` (503) error naming the key when no origin is set.
 *   Origins must be exact (`https://app.example.com`, no path); Android app
 *   origins (`android:apk-key-hash:…`) are accepted.
 * - User handles are the UTF-8 bytes of `userId`, base64url-encoded in the
 *   options (`user.id`); a sign-in response's `userHandle` decodes back to it
 *   with `Buffer.from(userHandle, 'base64url').toString('utf8')`.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './config.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
