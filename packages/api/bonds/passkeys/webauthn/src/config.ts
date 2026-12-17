/**
 * Relying-party configuration: validation shared by every ceremony, and
 * `getRpConfig()`, which reads the settings from the environment.
 *
 * @module
 */

// Side-effect import: registers this bond's configuration keys so a
// "not configured" error names the key and how to set it.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import type { PasskeyRpConfig } from '@molecule/api-passkeys'
import { configNotConfiguredError } from '@molecule/api-secrets'

/** The bond name reported with failure telemetry. */
export const BOND_NAME = 'passkeys-webauthn'

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const ANDROID_ORIGIN = /^android:apk-key-hash:[A-Za-z0-9_-]+$/

/**
 * Builds (and reports through `trackBondFailure`) the error thrown for a
 * server-side fault: an argument that cannot be right or an unusable stored
 * record. Never used for a bad browser response.
 *
 * @param operation - The provider operation that failed.
 * @param message - What is wrong and how to fix it.
 * @returns The error to throw.
 */
export const serverFault = (operation: string, message: string): Error => {
  const error = new Error(`@molecule/api-passkeys-webauthn ${operation}: ${message}`)
  trackBondFailure({ bond: BOND_NAME, operation, error })
  return error
}

/**
 * Whether a value is a bare, lowercase domain usable as a relying-party id
 * (`example.com`, `localhost`) — no scheme, port, path or IP address.
 *
 * @param value - The candidate rpId.
 * @returns `true` when the value is a valid rpId.
 */
export const isValidRpId = (value: unknown): value is string => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false
  const labels = value.split('.')
  if (!labels.every((label) => LABEL.test(label))) return false
  return !/^\d+$/.test(labels[labels.length - 1])
}

/**
 * Whether a value is an origin a passkey ceremony can run on: an `http(s)`
 * origin exactly as browsers serialize it (`https://app.example.com`,
 * `http://localhost:3000` — lowercase, no path or trailing slash), or an
 * Android app origin (`android:apk-key-hash:…`).
 *
 * @param value - The candidate origin.
 * @returns `true` when the value is a valid origin.
 */
export const isValidOrigin = (value: unknown): value is string => {
  if (typeof value !== 'string') return false
  if (ANDROID_ORIGIN.test(value)) return true
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === value
  } catch (_error) {
    return false
  }
}

/**
 * Validates a relying-party id and expected origins together, throwing a
 * server fault naming the problem. The rpId is NOT required to be a parent
 * of every origin: WebAuthn Related Origin Requests let other domains use it
 * (the browser checks that, and refuses a mismatch before the API is called).
 *
 * @param operation - The provider operation (for the error and telemetry).
 * @param rpId - The relying-party id.
 * @param origins - The expected origin(s).
 * @returns The origins as a non-empty array.
 * @throws {Error} If the rpId or any origin is invalid.
 */
export const assertRpBinding = (operation: string, rpId: unknown, origins: unknown): string[] => {
  if (!isValidRpId(rpId)) {
    throw serverFault(
      operation,
      `rpId ${JSON.stringify(rpId)} is not a bare lowercase domain (like "example.com" or "localhost").`,
    )
  }
  const list: unknown[] = Array.isArray(origins) ? origins : [origins]
  if (list.length === 0) throw serverFault(operation, 'expectedOrigin is empty.')
  const valid: string[] = []
  for (const origin of list) {
    if (!isValidOrigin(origin)) {
      throw serverFault(
        operation,
        `expected origin ${JSON.stringify(origin)} is not an origin like "https://app.example.com" (scheme + host + port, no path or trailing slash).`,
      )
    }
    valid.push(origin)
  }
  return valid
}

/**
 * Reads the relying-party settings from the environment on each call:
 *
 * - `PASSKEYS_ORIGINS` — comma-separated origins; defaults to `APP_ORIGIN`.
 * - `PASSKEYS_RP_ID` — the bare domain; defaults to the first origin's host.
 * - `PASSKEYS_RP_NAME` — the name authenticators show; defaults to the rpId.
 *
 * @returns The validated relying-party settings.
 * @throws {Error} A tagged `config.notConfigured` error (503) when neither
 *   `PASSKEYS_ORIGINS` nor `APP_ORIGIN` is set, or a plain error naming the
 *   variable when a value is invalid.
 */
export const getRpConfig = (): PasskeyRpConfig => {
  const rawOrigins = process.env.PASSKEYS_ORIGINS?.trim() || process.env.APP_ORIGIN?.trim()
  if (!rawOrigins) {
    const error = configNotConfiguredError('PASSKEYS_ORIGINS', 'passkey sign-in')
    trackBondFailure({ bond: BOND_NAME, operation: 'getRpConfig', error })
    throw error
  }
  const source = process.env.PASSKEYS_ORIGINS?.trim() ? 'PASSKEYS_ORIGINS' : 'APP_ORIGIN'
  const expectedOrigins = rawOrigins
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean)
  const invalid = expectedOrigins.find((origin) => !isValidOrigin(origin))
  if (invalid !== undefined || expectedOrigins.length === 0) {
    throw serverFault(
      'getRpConfig',
      `${source} must list origins like "https://app.example.com" (scheme + host + port, no path); got ${JSON.stringify(invalid ?? rawOrigins)}.`,
    )
  }

  const firstWebOrigin = expectedOrigins.find((origin) => !ANDROID_ORIGIN.test(origin))
  const rpId =
    process.env.PASSKEYS_RP_ID?.trim() ||
    (firstWebOrigin ? new URL(firstWebOrigin).hostname : undefined)
  if (!rpId) {
    const error = configNotConfiguredError('PASSKEYS_RP_ID', 'passkey sign-in')
    trackBondFailure({ bond: BOND_NAME, operation: 'getRpConfig', error })
    throw error
  }
  assertRpBinding('getRpConfig', rpId, expectedOrigins)

  const rpName = process.env.PASSKEYS_RP_NAME?.trim() || rpId
  return { rpId, rpName, expectedOrigins }
}
