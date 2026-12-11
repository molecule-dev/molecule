/**
 * Type definitions for the Firebase Cloud Messaging (FCM HTTP v1) push provider.
 *
 * @module
 */

import type { NativePushProvider } from '@molecule/api-push-notifications'

/**
 * Parsed Firebase service account credentials used to mint OAuth2 access tokens
 * for the FCM HTTP v1 API.
 */
export interface FcmServiceAccount {
  /** Firebase / Google Cloud project identifier. */
  project_id: string
  /** Service account email address (`iss` / `sub` in the OAuth2 JWT). */
  client_email: string
  /** PEM-encoded PKCS#8 RSA private key. */
  private_key: string
  /** OAuth2 token endpoint URL (defaults to `https://oauth2.googleapis.com/token`). */
  token_uri?: string
}

/**
 * Configuration accepted by `createProvider()` and `provider.configure()`.
 */
export interface FcmConfig {
  /** Full Firebase service account JSON string (alternative to individual fields). */
  serviceAccountJson?: string
  /** Firebase / Google Cloud project ID. */
  projectId?: string
  /** Service account client email. */
  clientEmail?: string
  /** Service account PEM private key (literal `\\n` sequences are unescaped automatically). */
  privateKey?: string
  /** OAuth2 token exchange URL (defaults to `https://oauth2.googleapis.com/token`). */
  tokenUri?: string
  /** FCM API base URL override (defaults to `https://fcm.googleapis.com`). */
  endpointBaseUrl?: string
  /** Optional custom `fetch` implementation (useful for tests or proxy agents). */
  fetch?: typeof globalThis.fetch
}

/**
 * Error thrown when an FCM HTTP v1 delivery fails.
 *
 * Dead/unregistered device tokens set `statusCode = 410` so callers can prune
 * stale subscriptions using the same `404`/`410` check as Web Push.
 */
export class FcmPushError extends Error {
  /** HTTP status code (normalized to `410` when FCM reports `UNREGISTERED`). */
  readonly statusCode: number
  /** FCM-specific error code (e.g. `'UNREGISTERED'`, `'INVALID_ARGUMENT'`). */
  readonly fcmErrorCode?: string
  /** Raw response body from FCM. */
  readonly body: string

  /**
   * Creates a structured FCM push delivery error.
   *
   * @param message - Human-readable error summary.
   * @param statusCode - HTTP status code (normalized to `410` for unregistered tokens).
   * @param body - Raw response body returned by FCM.
   * @param fcmErrorCode - Optional FCM v1 error code extracted from `error.details`.
   */
  constructor(message: string, statusCode: number, body: string, fcmErrorCode?: string) {
    super(message)
    this.name = 'FcmPushError'
    this.statusCode = statusCode
    this.body = body
    this.fcmErrorCode = fcmErrorCode
  }
}

/**
 * Extended `NativePushProvider` interface implemented by `@molecule/api-push-notifications-fcm`.
 */
export interface FcmPushNotificationProvider extends NativePushProvider {
  /** Configures Firebase service account credentials explicitly (otherwise read lazily from env). */
  configure(config?: FcmConfig): void
  /** Clears any cached OAuth2 access token (e.g. after credential rotation). */
  clearTokenCache(): void
}
