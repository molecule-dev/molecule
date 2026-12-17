/**
 * Environment-driven configuration, read on EACH call — never at import time
 * — so values resolved into `process.env` after import are the ones used.
 *
 * @module
 */

import { configNotConfiguredError } from '@molecule/api-secrets'

/** The Salesforce REST API version used when `SALESFORCE_API_VERSION` is not set. */
export const SALESFORCE_DEFAULT_API_VERSION = '62.0'

/** How long one Salesforce call may take before it is aborted, in milliseconds. */
export const SALESFORCE_TIMEOUT_MS = 15_000

/** The capability named in config-missing errors. */
const CAPABILITY = 'CRM'

/** Hosts that may be reached over plain `http:` (a local test double). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Validates a configured URL.
 * @param key - The environment variable, for messages.
 * @param raw - Its value.
 * @param allowPath - Whether a path prefix is allowed (an egress proxy).
 * @returns The URL without a trailing slash.
 * @throws {Error} When the value is not an https URL (http only for a loopback host), carries
 *   credentials, a query or a fragment, or has a path where none is allowed.
 */
const validateUrl = (key: string, raw: string, allowPath: boolean): string => {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch (error) {
    throw new Error(`${key} must be an absolute URL such as https://acme.my.salesforce.com`, {
      cause: error,
    })
  }
  const secure = url.protocol === 'https:'
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
  if (!secure && !loopback) {
    throw new Error(
      `${key} must use https:// (plain http:// is allowed only for localhost): the bearer ` +
        'token is sent to this host',
    )
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${key} must not contain credentials, a query string or a fragment`)
  }
  const path = url.pathname.replace(/\/+$/, '')
  if (path && !allowPath) {
    throw new Error(
      `${key} must be the bare My Domain URL such as https://acme.my.salesforce.com ` +
        `(got a path, ${path}); the bond appends /services/data/… itself`,
    )
  }
  return `${url.origin}${path}`
}

/**
 * Resolves the URL every call goes to: `SALESFORCE_BASE_URL` when set,
 * otherwise `SALESFORCE_INSTANCE_URL`.
 * @returns The origin (plus a proxy's path prefix), without a trailing slash.
 * @throws {Error} A tagged config-missing error when neither variable is set, or a plain
 *   error when the value is not a usable URL.
 */
export const resolveOrigin = (): string => {
  const override = process.env.SALESFORCE_BASE_URL
  if (override) return validateUrl('SALESFORCE_BASE_URL', override, true)
  const instance = process.env.SALESFORCE_INSTANCE_URL
  if (!instance) throw configNotConfiguredError('SALESFORCE_INSTANCE_URL', CAPABILITY)
  return validateUrl('SALESFORCE_INSTANCE_URL', instance, false)
}

/**
 * Resolves the REST API version from `SALESFORCE_API_VERSION`.
 * @returns The version without the `v`, e.g. `'62.0'`.
 * @throws {Error} When the value is not a version such as `62.0` or `v62.0`.
 */
export const resolveApiVersion = (): string => {
  const raw = process.env.SALESFORCE_API_VERSION?.trim()
  if (!raw) return SALESFORCE_DEFAULT_API_VERSION
  const version = raw.replace(/^v/i, '')
  if (!/^\d{2,3}\.0$/.test(version)) {
    throw new Error(`SALESFORCE_API_VERSION must be a version such as 62.0 (got ${raw})`)
  }
  return version
}

/** How the bond authenticates. */
export type SalesforceCredentials =
  | {
      /** A fixed access token, sent as-is; it cannot be renewed. */
      kind: 'static'
      /** The token. */
      accessToken: string
    }
  | {
      /** An OAuth 2.0 token exchange at `/services/oauth2/token`. */
      kind: 'exchange'
      /** The grant used. */
      grantType: 'client_credentials' | 'refresh_token'
      /** The connected app's consumer key. */
      clientId: string
      /** The connected app's consumer secret. */
      clientSecret: string
      /** The refresh token, for the `refresh_token` grant. */
      refreshToken?: string
    }

/**
 * Resolves the credentials. `SALESFORCE_CLIENT_ID` + `SALESFORCE_CLIENT_SECRET`
 * win when both are set (with `SALESFORCE_REFRESH_TOKEN`: the refresh-token
 * grant, otherwise client credentials); else `SALESFORCE_ACCESS_TOKEN`.
 * @returns The credentials.
 * @throws {Error} A tagged config-missing error naming the variable to set.
 */
export const resolveCredentials = (): SalesforceCredentials => {
  const clientId = process.env.SALESFORCE_CLIENT_ID
  const clientSecret = process.env.SALESFORCE_CLIENT_SECRET
  if (clientId && clientSecret) {
    const refreshToken = process.env.SALESFORCE_REFRESH_TOKEN
    return refreshToken
      ? { kind: 'exchange', grantType: 'refresh_token', clientId, clientSecret, refreshToken }
      : { kind: 'exchange', grantType: 'client_credentials', clientId, clientSecret }
  }
  const accessToken = process.env.SALESFORCE_ACCESS_TOKEN
  if (accessToken) return { kind: 'static', accessToken }
  // Half a client-credentials pair: name the missing half, not the token.
  if (clientId) throw configNotConfiguredError('SALESFORCE_CLIENT_SECRET', CAPABILITY)
  if (clientSecret) throw configNotConfiguredError('SALESFORCE_CLIENT_ID', CAPABILITY)
  throw configNotConfiguredError('SALESFORCE_ACCESS_TOKEN', CAPABILITY)
}
