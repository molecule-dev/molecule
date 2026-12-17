/**
 * Lazy environment resolution for the Inngest bond.
 *
 * Every value is read from `process.env` on EACH call — never cached at import
 * time — so keys a secrets bond resolves into the environment after this module
 * loads are honored on the next request. Blank (whitespace-only) values count
 * as unset, and surrounding whitespace (a pasted trailing newline) is trimmed.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so
// `configNotConfiguredError` can name the dashboard page for a missing key.
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

/** Inngest's Event API base URL. Override with `INNGEST_EVENT_BASE_URL`. */
export const INNGEST_DEFAULT_EVENT_BASE_URL = 'https://inn.gs'

/**
 * Inngest's REST API base URL (requests go to `<base>/v1/...`). Override with
 * `INNGEST_API_BASE_URL`; an override that already ends in `/v1` is accepted too.
 */
export const INNGEST_DEFAULT_API_BASE_URL = 'https://api.inngest.com'

/** How long one Inngest HTTP request may take before it is aborted, in milliseconds. */
export const INNGEST_REQUEST_TIMEOUT_MS = 15_000

/**
 * Reads one environment variable, trimmed, treating a blank value as unset.
 *
 * @param key - The environment variable name.
 * @returns The trimmed value, or `undefined` when unset or blank.
 */
const readEnv = (key: string): string | undefined => {
  const value = process.env[key]?.trim()
  return value ? value : undefined
}

/**
 * Resolves the Event API base URL, without a trailing slash.
 *
 * @returns `INNGEST_EVENT_BASE_URL`, or {@link INNGEST_DEFAULT_EVENT_BASE_URL}.
 */
export const resolveEventBaseUrl = (): string =>
  (readEnv('INNGEST_EVENT_BASE_URL') ?? INNGEST_DEFAULT_EVENT_BASE_URL).replace(/\/+$/, '')

/**
 * Resolves the REST API base URL, without a trailing slash or `/v1` suffix.
 *
 * @returns `INNGEST_API_BASE_URL`, or {@link INNGEST_DEFAULT_API_BASE_URL}.
 */
export const resolveApiBaseUrl = (): string =>
  (readEnv('INNGEST_API_BASE_URL') ?? INNGEST_DEFAULT_API_BASE_URL)
    .replace(/\/+$/, '')
    .replace(/\/v1$/, '')

/**
 * Returns the event key used to send events.
 *
 * @returns The `INNGEST_EVENT_KEY` value.
 * @throws {Error} A tagged config-missing error (503 `config.notConfigured`) when it is unset.
 */
export const requireEventKey = (): string => {
  const key = readEnv('INNGEST_EVENT_KEY')
  if (!key) throw configNotConfiguredError('INNGEST_EVENT_KEY', 'workflow event dispatch')
  return key
}

/**
 * Returns the signing keys to try, current key first, then the rotation fallback when set.
 *
 * @param capability - What the key is needed for, named in the config-missing error.
 * @returns `[INNGEST_SIGNING_KEY]` or `[INNGEST_SIGNING_KEY, INNGEST_SIGNING_KEY_FALLBACK]`.
 * @throws {Error} A tagged config-missing error (503 `config.notConfigured`) when `INNGEST_SIGNING_KEY` is unset.
 */
export const requireSigningKeys = (capability: string): [string, ...string[]] => {
  const key = readEnv('INNGEST_SIGNING_KEY')
  if (!key) throw configNotConfiguredError('INNGEST_SIGNING_KEY', capability)
  const fallback = readEnv('INNGEST_SIGNING_KEY_FALLBACK')
  return fallback && fallback !== key ? [key, fallback] : [key]
}

/**
 * Builds the branch-environment header for requests to Inngest.
 *
 * @returns `{ 'x-inngest-env': INNGEST_ENV }` when `INNGEST_ENV` is set, otherwise `{}`.
 */
export const envHeaders = (): Record<string, string> => {
  const env = readEnv('INNGEST_ENV')
  return env ? { 'x-inngest-env': env } : {}
}
