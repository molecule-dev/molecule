/**
 * Pusher HTTP client — a thin, signed `fetch` wrapper around the Channels
 * REST API (`/apps/<app id>/…`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { PusherApiError } from './errors.js'
import { signRequestQuery } from './signing.js'
import type { PusherApiRequest, PusherClient } from './types.js'

/** The cluster Pusher assumes when an app names none. Override with `PUSHER_CLUSTER`. */
export const PUSHER_DEFAULT_CLUSTER = 'mt1'

/**
 * Pusher's REST API base URL for the default cluster. `PUSHER_CLUSTER` selects
 * another cluster's host (`https://api-<cluster>.pusher.com`); `PUSHER_BASE_URL`
 * replaces the URL altogether.
 */
export const PUSHER_DEFAULT_BASE_URL = `https://api-${PUSHER_DEFAULT_CLUSTER}.pusher.com`

/** What the bond does with its credentials, named in config-missing errors. */
const CAPABILITY = 'realtime messaging'

/** How long one request to Pusher may take before it is aborted. */
const REQUEST_TIMEOUT_MS = 10_000

/** A cluster name is a DNS label fragment: it is interpolated into the API host. */
const CLUSTER_PATTERN = /^[a-z0-9-]+$/i

/** An app id sits in the signed request path, so it must need no escaping. */
const APP_ID_PATTERN = /^[A-Za-z0-9._~-]+$/

/**
 * Reads a required secret from the environment at call time.
 *
 * @param key - The environment variable name.
 * @returns The value.
 * @throws {Error} A tagged config-missing error (503 / `config.notConfigured`) naming the key.
 */
const requireSecret = (key: 'PUSHER_APP_ID' | 'PUSHER_KEY' | 'PUSHER_SECRET'): string => {
  const value = process.env[key]?.trim()
  if (!value) throw configNotConfiguredError(key, CAPABILITY)
  return value
}

/**
 * Resolves the key and secret every signature is made with. Read from the
 * environment on each call — never at import time — so a value resolved into
 * `process.env` after this module loads (a secrets bond resolving at startup)
 * is the one used.
 *
 * @returns The app key and secret.
 * @throws {Error} A tagged config-missing error (503 / `config.notConfigured`) naming `PUSHER_KEY` or `PUSHER_SECRET`.
 */
export const resolveSigningCredentials = (): { key: string; secret: string } => ({
  key: requireSecret('PUSHER_KEY'),
  secret: requireSecret('PUSHER_SECRET'),
})

/**
 * Resolves the REST API base URL from the environment on each call:
 * `PUSHER_BASE_URL` when set, else the host of `PUSHER_CLUSTER` (default
 * {@link PUSHER_DEFAULT_CLUSTER}). Any trailing slash is trimmed.
 *
 * @returns The base URL without a trailing slash.
 * @throws {TypeError} When `PUSHER_CLUSTER` is not a cluster name.
 */
export const resolveBaseUrl = (): string => {
  const override = process.env.PUSHER_BASE_URL?.trim()
  if (override) return override.replace(/\/+$/, '')
  const cluster = process.env.PUSHER_CLUSTER?.trim() || PUSHER_DEFAULT_CLUSTER
  if (!CLUSTER_PATTERN.test(cluster)) {
    throw new TypeError(
      'PUSHER_CLUSTER must be a Pusher cluster name such as "mt1", "eu" or "ap2" (letters, digits and hyphens only)',
    )
  }
  return `https://api-${cluster}.pusher.com`
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a 2xx body that is not JSON carries nothing the bond
    // reads; callers treat `undefined` as "no data".
    return undefined
  }
}

/**
 * Signs and sends one request. Every secret is read INSIDE the call.
 *
 * @param request - The API call to make.
 * @returns The parsed JSON response body.
 */
async function sendRequest(request: PusherApiRequest): Promise<unknown> {
  // Tagged config-missing errors → clean 503 + 'config.notConfigured'
  // instead of an opaque Pusher 401 from a request signed with nothing.
  const appId = requireSecret('PUSHER_APP_ID')
  const { key, secret } = resolveSigningCredentials()
  if (!APP_ID_PATTERN.test(appId)) {
    throw new TypeError('PUSHER_APP_ID must be the app_id shown beside the Pusher app keys')
  }

  const path = `/apps/${appId}${request.path}`
  const body = request.body === undefined ? undefined : JSON.stringify(request.body)
  const query = signRequestQuery({
    method: request.method,
    path,
    key,
    secret,
    body,
    params: request.params,
    timestampSeconds: Math.floor(Date.now() / 1000),
  })

  const response = await fetch(`${resolveBaseUrl()}${path}?${query}`, {
    method: request.method,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body }),
  })

  const text = await response.text()
  if (!response.ok) throw new PusherApiError(response.status, text)
  return parseJson(text)
}

/**
 * Names a failure's class for telemetry without carrying any request content.
 *
 * @param error - The thrown value.
 * @returns A class-stable name: `PusherHttp<status>`, `PusherNotConfigured` or `PusherError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof PusherApiError) return `PusherHttp${String(error.status)}`
  const tagged =
    typeof error === 'object' && error !== null && 'errorKey' in error ? error.errorKey : undefined
  return tagged === 'config.notConfigured' ? 'PusherNotConfigured' : 'PusherError'
}

/**
 * The shared client. Environment is read INSIDE `request()` — never at import
 * time — so credentials resolved into `process.env` after this module is
 * imported are the values used on the next call.
 */
const client: PusherClient = {
  async request(request) {
    try {
      return await sendRequest(request)
    } catch (error) {
      trackBondFailure({
        bond: 'realtime-pusher',
        operation: request.operation,
        error: { name: failureName(error) },
      })
      throw error
    }
  },
}

/**
 * Returns the Pusher HTTP client. Nothing is configured up front: the app id,
 * key, secret, cluster and base URL are read from the environment on every
 * request.
 *
 * @returns The Pusher client.
 */
export const getClient = (): PusherClient => client
