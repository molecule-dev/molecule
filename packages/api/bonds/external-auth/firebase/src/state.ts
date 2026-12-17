/**
 * INTERNAL shared state for the Firebase Auth integration — deliberately NOT
 * re-exported from the package barrel (`src/index.ts`), so none of this leaks
 * into the public API. Holds the configured settings, the cached signing keys
 * and the env-fallback resolution.
 */
import type { KeyObject } from 'node:crypto'

import type { FirebaseSettings } from './types.js'

/**
 * One fetched set of Google's public signing keys.
 */
export interface SigningKeyCache {
  /**
   * The URL the keys were fetched from. A different configured URL is a
   * cache miss.
   */
  url: string

  /**
   * The public keys, by key id (`kid`).
   */
  keys: Map<string, KeyObject>

  /**
   * When the keys were fetched, in milliseconds since the Unix epoch.
   */
  fetchedAtMs: number

  /**
   * When the keys must be fetched again, from the response's
   * `Cache-Control: max-age`.
   */
  expiresAtMs: number
}

/**
 * A signing-key fetch that has not settled yet, shared by every caller that
 * needs the same URL while it runs.
 */
export interface SigningKeyRequest {
  /**
   * The URL being fetched.
   */
  url: string

  /**
   * The fetch every concurrent caller awaits.
   */
  promise: Promise<SigningKeyCache>
}

/**
 * Mutable module state: explicit settings plus the signing-key cache.
 */
export interface FirebaseState {
  /**
   * Settings supplied via `configureFirebase()`. Take precedence over env.
   */
  settings: FirebaseSettings

  /**
   * The cached signing keys, or `null` before the first fetch.
   */
  keyCache: SigningKeyCache | null

  /**
   * The signing-key fetch in flight, or `null`.
   */
  keyRequest: SigningKeyRequest | null

  /**
   * Whether the "token is for another project" warning was already logged.
   */
  warnedProjectMismatch: boolean
}

/**
 * The single shared state instance.
 */
export const state: FirebaseState = {
  settings: {},
  keyCache: null,
  keyRequest: null,
  warnedProjectMismatch: false,
}

/**
 * Picks the explicit setting when it holds a value, else the environment
 * variable. Surrounding whitespace is dropped (a pasted value often carries a
 * trailing newline) and an empty value counts as not set.
 *
 * @param explicit - The value from `configureFirebase()`.
 * @param fromEnv - The environment variable's value.
 * @returns The effective value, or `undefined` when neither is set.
 */
const pick = (explicit: string | undefined, fromEnv: string | undefined): string | undefined =>
  explicit?.trim() || fromEnv?.trim() || undefined

/**
 * Resolves the effective settings: explicit `configureFirebase()` values
 * first, then environment variables. Called on every verification and lookup,
 * never at module load — so env vars set after import are picked up.
 *
 * @returns The effective settings; a field is `undefined` when it is not set.
 */
export const resolveSettings = (): FirebaseSettings => {
  const env = process.env
  return {
    projectId: pick(state.settings.projectId, env.FIREBASE_PROJECT_ID),
    webApiKey: pick(state.settings.webApiKey, env.FIREBASE_WEB_API_KEY),
    jwksUrl: pick(state.settings.jwksUrl, env.FIREBASE_JWKS_URL),
    baseUrl: pick(state.settings.baseUrl, env.FIREBASE_AUTH_BASE_URL),
  }
}
