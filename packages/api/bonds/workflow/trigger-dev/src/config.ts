/**
 * Trigger.dev configuration — read from the environment on every call, never
 * at import time, so values a secrets bond resolves into `process.env` after
 * import are honored.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so a
// config-missing error can name the key's setup URL even when this module is
// imported directly (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** Trigger.dev Cloud's API origin. Override with `TRIGGER_API_URL` for a self-hosted instance. */
export const TRIGGER_DEV_DEFAULT_API_URL = 'https://api.trigger.dev'

/** How long one HTTP request to Trigger.dev may take before it is aborted. */
export const TRIGGER_DEV_REQUEST_TIMEOUT_MS = 30_000

/** How many attempts a request gets: network failures, 408, 409, 429 and 5xx are retried. */
export const TRIGGER_DEV_MAX_ATTEMPTS = 3

/** The most tags Trigger.dev accepts on one run. */
export const TRIGGER_DEV_MAX_RUN_TAGS = 10

/** The longest run tag Trigger.dev accepts (tags must be under 128 characters). */
export const TRIGGER_DEV_MAX_TAG_LENGTH = 127

/**
 * Resolves the Trigger.dev API origin: `TRIGGER_API_URL` when set, otherwise
 * Trigger.dev Cloud, without a trailing slash. Like the official SDK's
 * variable, the value is an ORIGIN (`https://trigger.example.com`); the
 * versioned `/api/v1`, `/api/v2` and `/api/v3` paths are appended per endpoint.
 *
 * @returns The API origin without a trailing slash.
 */
export const resolveTriggerApiUrl = (): string =>
  (process.env.TRIGGER_API_URL?.trim() || TRIGGER_DEV_DEFAULT_API_URL).replace(/\/+$/, '')

/**
 * Returns `TRIGGER_SECRET_KEY`, or throws the tagged config-missing error
 * (clean 503 / `config.notConfigured`) naming it — never an opaque
 * Trigger.dev 401 from an unauthenticated request.
 *
 * @param capability - What the key is needed for, named in the error.
 * @returns The secret key.
 * @throws {Error} `configNotConfiguredError('TRIGGER_SECRET_KEY', capability)` when the key is not set.
 */
export const requireTriggerSecretKey = (capability: string): string => {
  const key = process.env.TRIGGER_SECRET_KEY?.trim()
  if (!key) throw configNotConfiguredError('TRIGGER_SECRET_KEY', capability)
  return key
}
