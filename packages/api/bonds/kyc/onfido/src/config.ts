/**
 * Onfido endpoint and default configuration.
 *
 * Every value derived from the environment is resolved on each call, so a
 * secret resolved into `process.env` after import is the value used.
 *
 * @module
 */

import type { KycVerificationType } from '@molecule/api-kyc'

import type { OnfidoRegion } from './types.js'

/** The Onfido API version this bond speaks. */
export const ONFIDO_API_VERSION = 'v3.6'

/** API base URL for each Onfido region (version path included). */
export const ONFIDO_REGION_BASE_URLS: Readonly<Record<OnfidoRegion, string>> = {
  eu: 'https://api.eu.onfido.com/v3.6',
  us: 'https://api.us.onfido.com/v3.6',
  ca: 'https://api.ca.onfido.com/v3.6',
}

/** Onfido's default API base URL (EU region). Override with `ONFIDO_REGION` or `ONFIDO_BASE_URL`. */
export const ONFIDO_DEFAULT_BASE_URL = ONFIDO_REGION_BASE_URLS.eu

/** Default request timeout in milliseconds. */
export const ONFIDO_DEFAULT_TIMEOUT_MS = 15_000

/**
 * Reports requested per verification type on the classic check path:
 * `document` is a document report plus a selfie comparison, `id_number`
 * the database-backed Identity Enhanced report, `address` a proof-of-address
 * document report.
 */
export const ONFIDO_DEFAULT_REPORT_NAMES: Readonly<Record<KycVerificationType, readonly string[]>> =
  {
    document: ['document', 'facial_similarity_photo'],
    id_number: ['identity_enhanced'],
    address: ['proof_of_address'],
  }

/**
 * Whether a string names a supported Onfido region.
 *
 * @param value - The candidate region.
 * @returns `true` for `eu`, `us` or `ca`.
 */
const isRegion = (value: string): value is OnfidoRegion =>
  Object.prototype.hasOwnProperty.call(ONFIDO_REGION_BASE_URLS, value)

/**
 * Resolves the API base URL: an explicit base URL wins, then
 * `ONFIDO_BASE_URL`, then the region (`region` option, `ONFIDO_REGION`, `eu`).
 * Trailing slashes are trimmed.
 *
 * @param overrides - Values passed to `createProvider`, if any.
 * @param overrides.baseUrl - Explicit base URL.
 * @param overrides.region - Explicit region.
 * @returns The base URL without a trailing slash.
 * @throws {TypeError} When the region is not `eu`, `us` or `ca`.
 */
export const resolveOnfidoBaseUrl = (
  overrides: { baseUrl?: string; region?: string } = {},
): string => {
  const explicit = overrides.baseUrl || process.env.ONFIDO_BASE_URL
  if (explicit) return explicit.trim().replace(/\/+$/, '')
  const region = (overrides.region || process.env.ONFIDO_REGION || 'eu').trim().toLowerCase()
  if (!isRegion(region)) {
    throw new TypeError(`ONFIDO_REGION must be one of eu, us or ca (got "${region}")`)
  }
  return ONFIDO_REGION_BASE_URLS[region]
}
