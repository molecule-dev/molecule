/**
 * INTERNAL shared state for the Clerk integration — deliberately NOT
 * re-exported from the package barrel (`src/index.ts`), so none of this leaks
 * into the public API. Holds the configured settings, the JWKS and user
 * caches, the env-fallback resolution, and the check every configured URL
 * passes before a request goes to it.
 *
 * @module
 */

import type { KeyObject } from 'node:crypto'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { CLERK_DEFAULT_BASE_URL, CLERK_DEFAULT_CLOCK_SKEW_SECONDS } from './constants.js'
import type { ClerkSettings, ClerkUser } from './types.js'

/**
 * The signing keys fetched from one JWKS URL.
 */
export interface JwksCacheEntry {
  /**
   * The usable RS256 public keys, by `kid`.
   */
  keys: Map<string, KeyObject>

  /**
   * When the keys stop being trusted, in milliseconds since the Unix epoch. `0` before the
   * first successful fetch.
   */
  expiresAt: number

  /**
   * The earliest time a token naming an unknown `kid` may cause another fetch.
   */
  nextRefreshAt: number

  /**
   * The fetch in flight, shared by every verification waiting on it.
   */
  pending?: Promise<Map<string, KeyObject>>
}

/**
 * One user looked up for `provider.verifyUserToken()`.
 */
export interface UserCacheEntry {
  /**
   * When the lookup stops being reused, in milliseconds since the Unix epoch.
   */
  expiresAt: number

  /**
   * The lookup, shared by every verification of that user while it is in flight.
   */
  user: Promise<ClerkUser | null>
}

/**
 * Mutable module state: explicit settings plus the caches.
 */
export interface ClerkState {
  /**
   * Settings supplied via `configureClerk()`. Take precedence over env.
   */
  settings: ClerkSettings

  /**
   * Fetched signing keys, by JWKS URL.
   */
  jwks: Map<string, JwksCacheEntry>

  /**
   * Looked-up users, by Clerk user id.
   */
  users: Map<string, UserCacheEntry>
}

/**
 * The single shared state instance.
 */
export const state: ClerkState = {
  settings: {},
  jwks: new Map(),
  users: new Map(),
}

/**
 * The effective settings of one call: explicit values first, environment second, defaults last.
 */
export interface ResolvedClerkSettings {
  /**
   * The secret key, when one is connected.
   */
  secretKey: string | undefined

  /**
   * The publishable key, when one is set.
   */
  publishableKey: string | undefined

  /**
   * The explicit JWKS URL, when one is set.
   */
  jwksUrl: string | undefined

  /**
   * The Backend API base URL, without a trailing slash.
   */
  baseUrl: string

  /**
   * The explicit issuer, without a trailing slash, when one is set.
   */
  issuer: string | undefined

  /**
   * The allowed `azp` origins, without trailing slashes. Empty when `azp` is not checked.
   */
  authorizedParties: string[]

  /**
   * The tolerated clock difference, in seconds.
   */
  clockSkewSeconds: number

  /**
   * Whether a session with `sts: 'pending'` is accepted.
   */
  acceptPendingSessions: boolean
}

/**
 * Removes trailing slashes, so `https://app.example.com/` and `https://app.example.com` compare
 * equal.
 * @param value - A URL or origin.
 * @returns The value without trailing slashes.
 */
export const trimTrailingSlashes = (value: string): string => value.replace(/\/+$/, '')

/**
 * Builds the error for a setting that is set but unusable. It carries the same 503 /
 * `config.notConfigured` tags as a missing setting, with a message that says what is wrong
 * instead of "is not set".
 * @param key - The setting's environment variable.
 * @param problem - What is wrong with the value, completing the sentence "<KEY> ...".
 * @param capability - What the unusable setting disables.
 * @returns The tagged error.
 */
export const invalidSettingError = (key: string, problem: string, capability: string): Error =>
  Object.assign(configNotConfiguredError(key, capability), {
    message: `${key} ${problem} — ${capability} is disabled.`,
  })

/**
 * Whether a plain-http URL to this host never leaves a trusted network: the machine itself, the
 * Docker host, or a private IPv4 range.
 * @param host - The URL's hostname, lowercased.
 * @returns `true` when plain http to this host is a private-network hop.
 */
const isPrivateHttpHost = (host: string): boolean => {
  if (host === 'localhost' || host === '[::1]') return true
  if (host === 'host.docker.internal' || host.endsWith('.docker.internal')) return true
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!octets) return false
  const [a, b, c, d] = octets.slice(1).map(Number)
  if ([a, b, c, d].some((octet) => octet > 255)) return false
  if (a === 10 || a === 127) return true
  if (a === 172) return b >= 16 && b <= 31
  return a === 192 && b === 168
}

/**
 * Parses a configured URL and refuses one that would carry the secret key, or fetch the signing
 * keys, in the clear across a public network: it must be `https://`, or `http://` to a private
 * host (a local test double). A URL with embedded credentials is refused too.
 * @param key - The setting's environment variable.
 * @param value - The configured URL.
 * @param capability - What the unusable setting disables.
 * @returns The parsed URL.
 * @throws {Error} A 503 `config.notConfigured` error naming the setting when the URL cannot be used.
 */
export const requireSecureUrl = (key: string, value: string, capability: string): URL => {
  if (!URL.canParse(value)) throw invalidSettingError(key, 'is not a URL', capability)
  const url = new URL(value)
  const secure =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && isPrivateHttpHost(url.hostname.toLowerCase()))
  if (!secure) {
    throw invalidSettingError(
      key,
      'must be an https:// URL (http:// is accepted for localhost and private-network hosts only)',
      capability,
    )
  }
  if (url.username || url.password) {
    throw invalidSettingError(key, 'must not contain a username or password', capability)
  }
  return url
}

/**
 * Whether a URL is on the Backend API: the same origin as the base URL, at the base path or below
 * it. Decides whether the secret key may be sent with a request to that URL, so the path must sit
 * under the base path segment by segment (`/v1/jwks` is under `/v1`, `/v10/jwks` is not).
 * @param url - The parsed URL to check.
 * @param baseUrl - The Backend API base URL.
 * @returns `true` when the URL is the base URL or below it; `false` otherwise, also when the base URL is not a URL.
 */
export const isUnder = (url: URL, baseUrl: string): boolean => {
  if (!URL.canParse(baseUrl)) return false
  const base = new URL(baseUrl)
  if (url.origin !== base.origin) return false
  const basePath = trimTrailingSlashes(base.pathname)
  return url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)
}

/**
 * Picks the first value that is set: an empty or whitespace-only string counts as unset, as an
 * empty line in a `.env` file does.
 * @param values - Candidates, in order of precedence.
 * @returns The first non-empty value, trimmed, or `undefined`.
 */
const firstSet = (...values: (string | undefined)[]): string | undefined => {
  for (const value of values) {
    const trimmed = value?.trim()
    if (trimmed) return trimmed
  }
  return undefined
}

/**
 * Resolves the effective settings: explicit `configureClerk()` values first, then environment
 * variables, then defaults. Called on every verification and Backend API call, never at module
 * load, so a secret resolved into `process.env` after import is picked up.
 * @returns The effective settings.
 */
export const resolveSettings = (): ResolvedClerkSettings => {
  const env = process.env
  const { settings } = state
  const issuer = firstSet(settings.issuer)
  const skew = settings.clockSkewSeconds
  return {
    secretKey: firstSet(settings.secretKey, env.CLERK_SECRET_KEY),
    publishableKey: firstSet(
      settings.publishableKey,
      env.CLERK_PUBLISHABLE_KEY,
      env.VITE_CLERK_PUBLISHABLE_KEY,
      env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY,
    ),
    jwksUrl: firstSet(settings.jwksUrl, env.CLERK_JWKS_URL),
    baseUrl: trimTrailingSlashes(
      firstSet(settings.baseUrl, env.CLERK_BASE_URL) ?? CLERK_DEFAULT_BASE_URL,
    ),
    issuer: issuer ? trimTrailingSlashes(issuer) : undefined,
    authorizedParties: (settings.authorizedParties ?? [])
      .map((origin) => trimTrailingSlashes(origin.trim()))
      .filter((origin) => origin.length > 0),
    clockSkewSeconds:
      typeof skew === 'number' && Number.isFinite(skew) && skew >= 0
        ? skew
        : CLERK_DEFAULT_CLOCK_SKEW_SECONDS,
    acceptPendingSessions: settings.acceptPendingSessions === true,
  }
}
