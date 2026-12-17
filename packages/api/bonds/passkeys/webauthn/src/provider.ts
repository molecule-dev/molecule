/**
 * The WebAuthn passkey provider: ceremony options and response verification
 * on `node:crypto`, with no third-party code.
 *
 * @module
 */

import { createHash, randomBytes } from 'node:crypto'

import { trackBondFailure } from '@molecule/api-analytics'
import type {
  AuthenticationOptionsParams,
  PasskeyCeremonyOptions,
  PasskeyCredentialRecord,
  PasskeyProvider,
  RegistrationOptionsParams,
  VerifyAuthenticationParams,
  VerifyAuthenticationResult,
  VerifyRegistrationParams,
  VerifyRegistrationResult,
} from '@molecule/api-passkeys'

import { verifyAttestationStatement } from './attestation.js'
import { checkAuthenticatorData, parseAuthenticatorData } from './authenticator-data.js'
import { fromBase64Url, toBase64Url } from './base64url.js'
import { type CborValue, decodeCbor, isCborMap } from './cbor.js'
import { checkClientData } from './client-data.js'
import { assertRpBinding, BOND_NAME, isValidRpId, serverFault } from './config.js'
import {
  coseToPublicKey,
  type CredentialPublicKey,
  exportSpki,
  importStoredPublicKey,
  SUPPORTED_ALGORITHMS,
  verifySignature,
} from './cose.js'
import { WebAuthnRejection } from './types.js'

/** How long the browser waits for the user when `timeoutMs` is not given. */
export const DEFAULT_TIMEOUT_MS = 60_000

/** The longest `timeoutMs` accepted (10 minutes). */
export const MAX_TIMEOUT_MS = 600_000

/** The size of every generated challenge, in bytes. */
export const CHALLENGE_BYTES = 32

/** The shortest `expectedChallenge` accepted, in bytes. */
export const MIN_CHALLENGE_BYTES = 16

/** WebAuthn caps the user handle at 64 bytes. */
export const MAX_USER_ID_BYTES = 64

const PREFERENCES = ['required', 'preferred', 'discouraged'] as const
type Preference = (typeof PREFERENCES)[number]

const MAX_COUNTER = 0xffffffff

const sha256 = (data: Uint8Array): Buffer => createHash('sha256').update(data).digest()

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const assertText = (operation: string, field: string, value: unknown): string => {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw serverFault(operation, `${field} must be a non-empty string.`)
  }
  return value
}

const assertPreference = (
  operation: string,
  field: string,
  value: unknown,
  fallback: Preference,
): Preference => {
  if (value === undefined) return fallback
  const match = PREFERENCES.find((preference) => preference === value)
  if (!match) {
    throw serverFault(operation, `${field} must be 'required', 'preferred' or 'discouraged'.`)
  }
  return match
}

const assertTimeout = (operation: string, value: unknown): number => {
  if (value === undefined) return DEFAULT_TIMEOUT_MS
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > MAX_TIMEOUT_MS
  ) {
    throw serverFault(
      operation,
      `timeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}.`,
    )
  }
  return value
}

const assertCredentialIds = (operation: string, field: string, value: unknown): string[] => {
  if (value === undefined) return []
  if (!Array.isArray(value))
    throw serverFault(operation, `${field} must be an array of credential ids.`)
  return value.map((id: unknown) => {
    const bytes = fromBase64Url(id)
    if (!bytes || bytes.length === 0) {
      throw serverFault(
        operation,
        `${field} holds ${JSON.stringify(id)}, which is not a base64url credential id.`,
      )
    }
    return toBase64Url(bytes)
  })
}

const decodeExpectedChallenge = (operation: string, value: unknown): Buffer => {
  const bytes = fromBase64Url(value)
  if (!bytes || bytes.length < MIN_CHALLENGE_BYTES) {
    throw serverFault(
      operation,
      'expectedChallenge must be the base64url challenge generate*Options() returned for this ceremony (read from server-side state).',
    )
  }
  return bytes
}

const assertBoolean = (operation: string, field: string, value: unknown): boolean => {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw serverFault(operation, `${field} must be a boolean.`)
  return value
}

interface StoredCredential {
  id: Buffer
  counter: number
  key: CredentialPublicKey
}

const loadStoredCredential = (operation: string, record: unknown): StoredCredential => {
  if (!isRecord(record))
    throw serverFault(operation, 'credential must be the stored credential record.')
  const id = fromBase64Url(record.id)
  if (!id || id.length === 0) {
    throw serverFault(operation, 'the stored credential record has no valid base64url id.')
  }
  const { counter } = record
  if (
    typeof counter !== 'number' ||
    !Number.isInteger(counter) ||
    counter < 0 ||
    counter > MAX_COUNTER
  ) {
    throw serverFault(
      operation,
      'the stored credential record counter must be a whole number from 0 to 4294967295.',
    )
  }
  const publicKeyBytes = fromBase64Url(record.publicKey)
  const key = publicKeyBytes && importStoredPublicKey(publicKeyBytes)
  if (!key) {
    throw serverFault(
      operation,
      'the stored credential record publicKey is not a supported ES256, RS256 or EdDSA key (base64url SPKI or COSE). Store result.credential from verifyRegistration() unchanged.',
    )
  }
  if (record.algorithm !== undefined && record.algorithm !== key.algorithm) {
    throw serverFault(
      operation,
      `the stored credential record algorithm ${String(record.algorithm)} does not match its public key (${key.algorithm}).`,
    )
  }
  return { id, counter, key }
}

/**
 * Runs a verification, turning a {@link WebAuthnRejection} into
 * `{ verified: false, reason }` and reporting any other error before
 * rethrowing it.
 *
 * @param operation - The operation name for telemetry.
 * @param run - The checks.
 * @returns The verification result.
 */
const settle = <T extends { verified: boolean; reason?: string }>(
  operation: string,
  run: () => T,
): T | { verified: false; reason: string } => {
  try {
    return run()
  } catch (error) {
    if (error instanceof WebAuthnRejection) return { verified: false, reason: error.reason }
    trackBondFailure({ bond: BOND_NAME, operation, error })
    throw error
  }
}

const readResponseEnvelope = (
  response: unknown,
): { id: Buffer; inner: Record<string, unknown> } => {
  if (!isRecord(response) || response.type !== 'public-key' || !isRecord(response.response)) {
    throw new WebAuthnRejection('malformed-response')
  }
  const id = fromBase64Url(response.id)
  const rawId = fromBase64Url(response.rawId)
  if (!id || !rawId || id.length === 0) throw new WebAuthnRejection('malformed-response')
  if (!id.equals(rawId)) throw new WebAuthnRejection('credential-id-mismatch')
  return { id, inner: response.response }
}

const readBinary = (value: unknown): Buffer => {
  const bytes = fromBase64Url(value)
  if (!bytes || bytes.length === 0) throw new WebAuthnRejection('malformed-response')
  return bytes
}

const readTransports = (value: unknown): string[] | undefined => {
  if (!Array.isArray(value)) return undefined
  const transports = [
    ...new Set(value.filter((t): t is string => typeof t === 'string' && t.length > 0)),
  ]
  return transports.length > 0 ? transports : undefined
}

/**
 * Creates the challenge and `PublicKeyCredentialCreationOptionsJSON` that
 * start a registration. The options offer ES256, EdDSA and RS256, ask for
 * `attestation: 'none'`, and request the `credProps` extension.
 *
 * @param params - The relying party and the user the passkey is for.
 * @returns A fresh 32-byte base64url challenge and the browser options.
 * @throws {Error} If a parameter cannot be right (an rpId that is not a bare
 *   domain, an empty or over-64-byte `userId`, an invalid timeout or id).
 */
export const generateRegistrationOptions = async (
  params: RegistrationOptionsParams,
): Promise<PasskeyCeremonyOptions> => {
  const operation = 'generateRegistrationOptions'
  if (!isValidRpId(params.rpId)) {
    throw serverFault(
      operation,
      `rpId ${JSON.stringify(params.rpId)} is not a bare lowercase domain (like "example.com" or "localhost").`,
    )
  }
  const rpName = assertText(operation, 'rpName', params.rpName)
  const userId = assertText(operation, 'userId', params.userId)
  if (Buffer.byteLength(userId, 'utf8') > MAX_USER_ID_BYTES) {
    throw serverFault(
      operation,
      `userId must be at most ${MAX_USER_ID_BYTES} bytes (use your database id, not an email).`,
    )
  }
  const userName = assertText(operation, 'userName', params.userName)
  const displayName =
    params.userDisplayName === undefined
      ? userName
      : assertText(operation, 'userDisplayName', params.userDisplayName)
  const excludeCredentials = assertCredentialIds(
    operation,
    'excludeCredentialIds',
    params.excludeCredentialIds,
  )
  const userVerification = assertPreference(
    operation,
    'userVerification',
    params.userVerification,
    'preferred',
  )
  const residentKey = assertPreference(operation, 'residentKey', params.residentKey, 'preferred')
  const timeout = assertTimeout(operation, params.timeoutMs)

  const challenge = toBase64Url(randomBytes(CHALLENGE_BYTES))
  return {
    challenge,
    options: {
      challenge,
      rp: { id: params.rpId, name: rpName },
      user: { id: toBase64Url(Buffer.from(userId, 'utf8')), name: userName, displayName },
      pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      timeout,
      attestation: 'none',
      excludeCredentials: excludeCredentials.map((id) => ({ type: 'public-key', id })),
      authenticatorSelection: {
        residentKey,
        requireResidentKey: residentKey === 'required',
        userVerification,
      },
      extensions: { credProps: true },
    },
  }
}

/**
 * Verifies a registration response (`credential.toJSON()` from
 * `navigator.credentials.create()`): client data type, challenge and origin;
 * rpId hash and User Present / User Verified flags; the credential id; the
 * COSE public key; and a `none` or `packed` attestation statement.
 *
 * @param params - The response and the expected challenge, origin(s) and rpId.
 * @returns `{ verified: true, credential }` with the record to store, or
 *   `{ verified: false, reason }` naming the failed check.
 * @throws {Error} If an expected value cannot be right (not a response fault).
 */
export const verifyRegistration = async (
  params: VerifyRegistrationParams,
): Promise<VerifyRegistrationResult> => {
  const operation = 'verifyRegistration'
  const challenge = decodeExpectedChallenge(operation, params.expectedChallenge)
  const origins = assertRpBinding(operation, params.expectedRpId, params.expectedOrigin)
  const requireUserVerification = assertBoolean(
    operation,
    'requireUserVerification',
    params.requireUserVerification,
  )

  return settle(operation, (): VerifyRegistrationResult => {
    const { id, inner } = readResponseEnvelope(params.response)
    const clientDataJson = checkClientData(
      inner.clientDataJSON,
      'webauthn.create',
      challenge,
      origins,
    )

    let attestation: CborValue
    try {
      attestation = decodeCbor(readBinary(inner.attestationObject))
    } catch (error) {
      if (error instanceof WebAuthnRejection) throw error
      throw new WebAuthnRejection('malformed-attestation')
    }
    if (!isCborMap(attestation)) throw new WebAuthnRejection('malformed-attestation')
    const fmt = attestation.get('fmt')
    const attStmt = attestation.get('attStmt')
    const authDataBytes = attestation.get('authData')
    if (typeof fmt !== 'string' || !isCborMap(attStmt) || !(authDataBytes instanceof Uint8Array)) {
      throw new WebAuthnRejection('malformed-attestation')
    }

    const authData = parseAuthenticatorData(authDataBytes)
    checkAuthenticatorData(authData, params.expectedRpId, requireUserVerification)
    const attested = authData.attestedCredential
    if (!attested) throw new WebAuthnRejection('missing-credential-data')
    if (!id.equals(attested.credentialId)) throw new WebAuthnRejection('credential-id-mismatch')

    const credentialKey = coseToPublicKey(attested.credentialPublicKey)
    verifyAttestationStatement(fmt, attStmt, authDataBytes, sha256(clientDataJson), credentialKey)

    const transports = readTransports(inner.transports)
    const credential: PasskeyCredentialRecord = {
      id: toBase64Url(id),
      publicKey: exportSpki(credentialKey.key),
      counter: authData.signCount,
      ...(transports ? { transports } : {}),
      algorithm: credentialKey.algorithm,
      deviceType: authData.flags.backupEligible ? 'multiDevice' : 'singleDevice',
      backedUp: authData.flags.backedUp,
    }
    return { verified: true, credential }
  })
}

/**
 * Creates the challenge and `PublicKeyCredentialRequestOptionsJSON` that
 * start a sign-in.
 *
 * @param params - The rpId and, optionally, the allowed credential ids.
 * @returns A fresh 32-byte base64url challenge and the browser options.
 * @throws {Error} If a parameter cannot be right.
 */
export const generateAuthenticationOptions = async (
  params: AuthenticationOptionsParams,
): Promise<PasskeyCeremonyOptions> => {
  const operation = 'generateAuthenticationOptions'
  if (!isValidRpId(params.rpId)) {
    throw serverFault(
      operation,
      `rpId ${JSON.stringify(params.rpId)} is not a bare lowercase domain (like "example.com" or "localhost").`,
    )
  }
  const allowCredentials = assertCredentialIds(
    operation,
    'allowCredentialIds',
    params.allowCredentialIds,
  )
  const userVerification = assertPreference(
    operation,
    'userVerification',
    params.userVerification,
    'preferred',
  )
  const timeout = assertTimeout(operation, params.timeoutMs)

  const challenge = toBase64Url(randomBytes(CHALLENGE_BYTES))
  return {
    challenge,
    options: {
      challenge,
      rpId: params.rpId,
      timeout,
      userVerification,
      ...(allowCredentials.length > 0
        ? { allowCredentials: allowCredentials.map((id) => ({ type: 'public-key', id })) }
        : {}),
    },
  }
}

/**
 * Verifies a sign-in response (`credential.toJSON()` from
 * `navigator.credentials.get()`) against the stored credential record:
 * credential id, client data type, challenge and origin, rpId hash and flags,
 * the signature over `authenticatorData ‖ SHA-256(clientDataJSON)`, and the
 * signature counter (it must increase whenever either counter is non-zero).
 *
 * @param params - The response, the stored record, and the expected
 *   challenge, origin(s) and rpId.
 * @returns `{ verified: true, newCounter, userVerified }`, or
 *   `{ verified: false, reason }` naming the failed check.
 * @throws {Error} If an expected value cannot be right or the stored record
 *   is unusable (not a response fault).
 */
export const verifyAuthentication = async (
  params: VerifyAuthenticationParams,
): Promise<VerifyAuthenticationResult> => {
  const operation = 'verifyAuthentication'
  const challenge = decodeExpectedChallenge(operation, params.expectedChallenge)
  const origins = assertRpBinding(operation, params.expectedRpId, params.expectedOrigin)
  const requireUserVerification = assertBoolean(
    operation,
    'requireUserVerification',
    params.requireUserVerification,
  )
  const stored = loadStoredCredential(operation, params.credential)

  return settle(operation, (): VerifyAuthenticationResult => {
    const { id, inner } = readResponseEnvelope(params.response)
    if (!id.equals(stored.id)) throw new WebAuthnRejection('credential-id-mismatch')
    const clientDataJson = checkClientData(inner.clientDataJSON, 'webauthn.get', challenge, origins)
    const authDataBytes = readBinary(inner.authenticatorData)
    const signature = readBinary(inner.signature)

    const authData = parseAuthenticatorData(authDataBytes)
    checkAuthenticatorData(authData, params.expectedRpId, requireUserVerification)

    const signed = Buffer.concat([authDataBytes, sha256(clientDataJson)])
    if (!verifySignature(stored.key.algorithm, stored.key.key, signed, signature)) {
      throw new WebAuthnRejection('signature-invalid')
    }

    const newCounter = authData.signCount
    if ((newCounter > 0 || stored.counter > 0) && newCounter <= stored.counter) {
      throw new WebAuthnRejection('counter-not-increased')
    }
    return { verified: true, newCounter, userVerified: authData.flags.userVerified }
  })
}

/**
 * The WebAuthn passkey provider implementing `@molecule/api-passkeys`.
 */
export const provider: PasskeyProvider = {
  generateRegistrationOptions,
  verifyRegistration,
  generateAuthenticationOptions,
  verifyAuthentication,
}
