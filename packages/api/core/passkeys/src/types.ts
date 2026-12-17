/**
 * Type definitions for the passkeys (WebAuthn) core interface.
 *
 * Every binary value on this interface (credential ids, public keys,
 * challenges, the fields of a browser response) is a **base64url string
 * without padding** — the encoding `PublicKeyCredential.toJSON()` and
 * `PublicKeyCredential.parseCreationOptionsFromJSON()` use in the browser, so
 * values travel between browser, API and database as plain JSON.
 *
 * @module
 */

/**
 * How strongly a ceremony asks the authenticator to verify the user (a
 * biometric or the device PIN), as opposed to a bare "someone touched it".
 */
export type PasskeyUserVerification = 'required' | 'preferred' | 'discouraged'

/**
 * Whether registration asks for a discoverable credential — one the
 * authenticator can offer without the server naming it first, which is what
 * makes sign-in without typing a username possible.
 */
export type PasskeyResidentKey = 'required' | 'preferred' | 'discouraged'

/**
 * Whether a passkey can leave the authenticator it was created on:
 * `'multiDevice'` passkeys sync through a provider (iCloud Keychain, Google
 * Password Manager, a password manager), `'singleDevice'` ones are bound to
 * one device or security key.
 */
export type PasskeyDeviceType = 'singleDevice' | 'multiDevice'

/**
 * One registered passkey, as YOUR database stores it. `verifyRegistration()`
 * returns it; persist every field unchanged (alongside the id of the user it
 * belongs to) and hand the same record back to `verifyAuthentication()`.
 */
export interface PasskeyCredentialRecord {
  /**
   * The credential id (base64url). Globally unique — give its column a UNIQUE
   * constraint across ALL users and refuse a registration whose id already
   * exists. Sign-in looks the record up by this id.
   */
  id: string

  /**
   * The credential's public key (base64url): DER `SubjectPublicKeyInfo`, the
   * same bytes the browser's `getPublicKey()` returns. A provider may also
   * accept a COSE-encoded key here, for records created by another library.
   * This is a PUBLIC key — it is not a secret, but it must be stored intact.
   */
  publicKey: string

  /**
   * The authenticator's signature counter at the last successful ceremony.
   * Overwrite it with `VerifyAuthenticationResult.newCounter` after every
   * successful sign-in. Many passkeys always report `0`; that is normal.
   */
  counter: number

  /**
   * How the browser can reach the authenticator (`'internal'`, `'hybrid'`,
   * `'usb'`, `'nfc'`, `'ble'`, …), as reported at registration. Unknown
   * values are kept as-is.
   */
  transports?: string[]

  /**
   * The COSE algorithm identifier of the key: `-7` (ES256), `-257` (RS256)
   * or `-8` (EdDSA).
   */
  algorithm?: number

  /**
   * Whether the passkey is bound to one device or can sync across devices.
   */
  deviceType?: PasskeyDeviceType

  /**
   * Whether the passkey was backed up (synced) when it was registered.
   */
  backedUp?: boolean
}

/**
 * The relying-party settings every ceremony of one app shares. Resolve them
 * ONCE from server configuration (a bond may read them from the environment)
 * and pass them to every call — never take any of them from a request.
 */
export interface PasskeyRpConfig {
  /**
   * The relying-party id: the bare domain passkeys are bound to
   * (`'example.com'`, `'localhost'`) — no scheme, port or path. It must equal
   * the app's hostname or a parent domain of it, and it must never change:
   * passkeys registered under one id do not work under another.
   */
  rpId: string

  /**
   * The human-readable app name authenticators show next to the passkey.
   */
  rpName: string

  /**
   * The origin(s) the app's pages are served from
   * (`'https://app.example.com'`, `'http://localhost:3000'`). A response
   * created on any other origin is rejected.
   */
  expectedOrigins: string | string[]
}

/**
 * Parameters for starting a passkey registration.
 */
export interface RegistrationOptionsParams {
  /**
   * The relying-party id (see {@link PasskeyRpConfig.rpId}).
   */
  rpId: string

  /**
   * The app name shown by the authenticator (see {@link PasskeyRpConfig.rpName}).
   */
  rpName: string

  /**
   * YOUR stable id for the user (a database id, at most 64 bytes). Never an
   * email address or username: the authenticator stores this value, and the
   * browser hands it back on sign-in.
   */
  userId: string

  /**
   * The account name the authenticator lists the passkey under (typically
   * the email address or username).
   */
  userName: string

  /**
   * A friendly name for the account. Defaults to `userName`.
   */
  userDisplayName?: string

  /**
   * The ids of the passkeys this user has already registered, so the same
   * authenticator is not registered twice.
   */
  excludeCredentialIds?: string[]

  /**
   * Whether the authenticator should verify the user. Defaults to
   * `'preferred'`.
   */
  userVerification?: PasskeyUserVerification

  /**
   * Whether to ask for a discoverable credential. Defaults to `'preferred'`.
   */
  residentKey?: PasskeyResidentKey

  /**
   * How long the browser waits for the user, in milliseconds. Defaults to
   * 60 000.
   */
  timeoutMs?: number
}

/**
 * Parameters for starting a passkey sign-in.
 */
export interface AuthenticationOptionsParams {
  /**
   * The relying-party id (see {@link PasskeyRpConfig.rpId}).
   */
  rpId: string

  /**
   * Restricts sign-in to these credential ids — the passkeys of an account
   * the user has already named. Omit it to let the browser offer every
   * passkey it holds for this app (sign-in without a username).
   */
  allowCredentialIds?: string[]

  /**
   * Whether the authenticator should verify the user. Defaults to
   * `'preferred'`.
   */
  userVerification?: PasskeyUserVerification

  /**
   * How long the browser waits for the user, in milliseconds. Defaults to
   * 60 000.
   */
  timeoutMs?: number
}

/**
 * What a provider returns to start a ceremony.
 */
export interface PasskeyCeremonyOptions {
  /**
   * The one-time challenge (base64url). Store it SERVER-SIDE, tied to the
   * session or pending sign-in that asked for it, and pass it back as
   * `expectedChallenge` when the browser's response arrives. Use it once,
   * then delete it — whether verification passed or failed.
   */
  challenge: string

  /**
   * The options to send to the browser as JSON, unchanged. The browser turns
   * them into a WebAuthn call with
   * `PublicKeyCredential.parseCreationOptionsFromJSON(options)` (registration)
   * or `PublicKeyCredential.parseRequestOptionsFromJSON(options)` (sign-in).
   */
  options: Record<string, unknown>
}

/**
 * The browser's answer to a registration, exactly as `credential.toJSON()`
 * produces it after `navigator.credentials.create()`. Post it to the API as
 * the JSON request body.
 */
export interface RegistrationResponseJson {
  /**
   * The credential id (base64url).
   */
  id: string

  /**
   * The credential id again, as the browser's raw bytes (base64url).
   */
  rawId: string

  /**
   * The credential type — always `'public-key'`.
   */
  type: string

  /**
   * The authenticator's attestation response.
   */
  response: {
    /**
     * What the browser signed: the ceremony type, challenge and origin
     * (base64url of a JSON document).
     */
    clientDataJSON: string

    /**
     * The new credential and the authenticator's statement about it
     * (base64url of a CBOR document).
     */
    attestationObject: string

    /**
     * The authenticator data on its own (base64url). Informational — a
     * provider reads the copy inside `attestationObject`.
     */
    authenticatorData?: string

    /**
     * The credential's public key as the browser parsed it (base64url).
     * Informational — a provider reads the key inside `attestationObject`.
     */
    publicKey?: string

    /**
     * The key's COSE algorithm identifier as the browser parsed it.
     * Informational.
     */
    publicKeyAlgorithm?: number

    /**
     * How the browser can reach the authenticator.
     */
    transports?: string[]
  }

  /**
   * `'platform'` (built into the device) or `'cross-platform'` (a security
   * key or a phone), when the browser reports it.
   */
  authenticatorAttachment?: string

  /**
   * Results of any WebAuthn extensions the browser processed.
   */
  clientExtensionResults?: unknown
}

/**
 * The browser's answer to a sign-in, exactly as `credential.toJSON()`
 * produces it after `navigator.credentials.get()`. Post it to the API as the
 * JSON request body.
 */
export interface AuthenticationResponseJson {
  /**
   * The id of the credential that signed (base64url). Look the stored
   * {@link PasskeyCredentialRecord} up by this value.
   */
  id: string

  /**
   * The credential id again, as the browser's raw bytes (base64url).
   */
  rawId: string

  /**
   * The credential type — always `'public-key'`.
   */
  type: string

  /**
   * The authenticator's assertion response.
   */
  response: {
    /**
     * What the browser signed: the ceremony type, challenge and origin
     * (base64url of a JSON document).
     */
    clientDataJSON: string

    /**
     * The authenticator's flags and signature counter (base64url).
     */
    authenticatorData: string

    /**
     * The signature over the authenticator data and the client data hash
     * (base64url).
     */
    signature: string

    /**
     * The `userId` given at registration, as the authenticator stored it
     * (base64url of its UTF-8 bytes). Present for discoverable credentials.
     * It is a HINT from the client: the account to sign in is the owner of
     * the stored credential record, never this value on its own.
     */
    userHandle?: string
  }

  /**
   * `'platform'` or `'cross-platform'`, when the browser reports it.
   */
  authenticatorAttachment?: string

  /**
   * Results of any WebAuthn extensions the browser processed.
   */
  clientExtensionResults?: unknown
}

/**
 * Parameters for verifying the browser's registration response.
 */
export interface VerifyRegistrationParams {
  /**
   * The request body the browser posted (`credential.toJSON()`).
   */
  response: RegistrationResponseJson

  /**
   * The challenge `generateRegistrationOptions()` returned for THIS
   * ceremony, read from your server-side store — never from the request.
   */
  expectedChallenge: string

  /**
   * The origin(s) the app is served from, from server configuration (see
   * {@link PasskeyRpConfig.expectedOrigins}) — never the request's `Origin`
   * header.
   */
  expectedOrigin: string | string[]

  /**
   * The relying-party id the options were generated with.
   */
  expectedRpId: string

  /**
   * Reject the response unless the authenticator verified the user (a
   * biometric or PIN). Set it when the options asked for
   * `userVerification: 'required'`. Defaults to `false`.
   */
  requireUserVerification?: boolean
}

/**
 * Result of verifying a registration response.
 */
export interface VerifyRegistrationResult {
  /**
   * Whether the response is a valid registration for the expected challenge,
   * origin and relying party. Store the credential only when this is `true`.
   */
  verified: boolean

  /**
   * The record to store — present only when `verified` is `true`.
   */
  credential?: PasskeyCredentialRecord

  /**
   * Present only when `verified` is `false`: a short, stable, machine-readable
   * code naming the check that failed (for example `'challenge-mismatch'` or
   * `'origin-mismatch'`; the bonded provider documents its codes). Log it;
   * show the user a plain "that didn't work, please try again".
   */
  reason?: string
}

/**
 * Parameters for verifying the browser's sign-in response.
 */
export interface VerifyAuthenticationParams {
  /**
   * The request body the browser posted (`credential.toJSON()`).
   */
  response: AuthenticationResponseJson

  /**
   * The stored record whose `id` equals `response.id`, loaded from YOUR
   * database on the server.
   */
  credential: PasskeyCredentialRecord

  /**
   * The challenge `generateAuthenticationOptions()` returned for THIS
   * ceremony, read from your server-side store — never from the request.
   */
  expectedChallenge: string

  /**
   * The origin(s) the app is served from, from server configuration (see
   * {@link PasskeyRpConfig.expectedOrigins}) — never the request's `Origin`
   * header.
   */
  expectedOrigin: string | string[]

  /**
   * The relying-party id the options were generated with.
   */
  expectedRpId: string

  /**
   * Reject the response unless the authenticator verified the user (a
   * biometric or PIN). Set it when the options asked for
   * `userVerification: 'required'`. Defaults to `false`.
   */
  requireUserVerification?: boolean
}

/**
 * Result of verifying a sign-in response.
 */
export interface VerifyAuthenticationResult {
  /**
   * Whether the response proves possession of the stored credential for the
   * expected challenge, origin and relying party. Sign the user in only when
   * this is `true`.
   */
  verified: boolean

  /**
   * The authenticator's signature counter — present only when `verified` is
   * `true`. Persist it as the record's `counter` before answering.
   */
  newCounter?: number

  /**
   * Whether the authenticator verified the user (a biometric or PIN) —
   * present only when `verified` is `true`.
   */
  userVerified?: boolean

  /**
   * Present only when `verified` is `false`: a short, stable, machine-readable
   * code naming the check that failed (for example `'signature-invalid'` or
   * `'counter-not-increased'`; the bonded provider documents its codes). Log
   * it; show the user a plain "that didn't work, please try again".
   */
  reason?: string
}

/**
 * Passkey provider interface. Each bond implements the WebAuthn relying-party
 * operations: issuing the options that start a ceremony and verifying the
 * response that ends it.
 *
 * The `verify*` methods RESOLVE `{ verified: false, reason }` for anything
 * wrong with the browser's response (a wrong challenge, origin or signature,
 * malformed data) — they do not throw for it. They REJECT only for a
 * server-side fault: arguments that cannot be right (an empty challenge, an
 * `rpId` that is not a bare domain) or a stored credential record that is
 * unusable. A rejection is never a pass.
 */
export interface PasskeyProvider {
  /**
   * Creates the challenge and browser options that start a registration.
   */
  generateRegistrationOptions(params: RegistrationOptionsParams): Promise<PasskeyCeremonyOptions>

  /**
   * Verifies the browser's registration response and returns the credential
   * record to store.
   */
  verifyRegistration(params: VerifyRegistrationParams): Promise<VerifyRegistrationResult>

  /**
   * Creates the challenge and browser options that start a sign-in.
   */
  generateAuthenticationOptions(
    params: AuthenticationOptionsParams,
  ): Promise<PasskeyCeremonyOptions>

  /**
   * Verifies the browser's sign-in response against a stored credential
   * record.
   */
  verifyAuthentication(params: VerifyAuthenticationParams): Promise<VerifyAuthenticationResult>
}
