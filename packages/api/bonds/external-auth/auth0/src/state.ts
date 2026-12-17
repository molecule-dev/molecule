/**
 * INTERNAL shared state for the Auth0 integration — deliberately NOT
 * re-exported from the package barrel (`src/index.ts`), so none of this leaks
 * into the public API. Holds the configured settings, the signing-key and
 * Management API token caches, and the env-fallback resolution.
 */
import type { KeyObject } from 'node:crypto'

import { AUTH0_DEFAULT_BASE_URL } from './transport.js'
import type { Auth0Settings } from './types.js'

/**
 * One fetched signing-key set.
 */
export interface JwksCache {
  /** The JWKS URL the keys came from; a different URL never reuses them. */
  key: string
  /** Usable RS256 public keys by key id (`kid`). */
  keys: Map<string, KeyObject>
  /** When the set was fetched, in milliseconds since the epoch. */
  fetchedAt: number
  /** When the set must be fetched again, in milliseconds since the epoch. */
  expiresAt: number
}

/**
 * One cached Management API access token.
 */
export interface ManagementTokenCache {
  /** The token endpoint, audience and client id it was issued for. */
  key: string
  /** The bearer token. */
  accessToken: string
  /** When it stops being reused, in milliseconds since the epoch. */
  expiresAt: number
}

/**
 * A cached value plus the request that is currently replacing it, if any.
 */
export interface CacheSlot<T> {
  /** The last stored value. */
  value: T | null
  /** The request in flight, shared by every caller that asks for the same key before it settles. */
  pending: { key: string; promise: Promise<T> } | null
}

/**
 * Mutable module state: explicit settings plus the caches.
 */
export interface Auth0State {
  /**
   * Settings supplied via `configureAuth0()`. Take precedence over env.
   */
  settings: Auth0Settings

  /**
   * The tenant's signing keys.
   */
  jwks: CacheSlot<JwksCache>

  /**
   * The Management API access token.
   */
  managementToken: CacheSlot<ManagementTokenCache>
}

/**
 * The single shared state instance.
 */
export const state: Auth0State = {
  settings: {},
  jwks: { value: null, pending: null },
  managementToken: { value: null, pending: null },
}

/**
 * Forgets the cached signing keys and Management API token, and detaches any
 * request in flight so its late result is not stored.
 */
export const clearCaches = (): void => {
  state.jwks = { value: null, pending: null }
  state.managementToken = { value: null, pending: null }
}

/**
 * Loads a fresh value into a cache slot. Callers that ask for the same key
 * while a load is in flight share that one request; a failed load stores
 * nothing, so the next call tries again.
 *
 * @param slot - The cache slot to fill.
 * @param key - What is being loaded (a URL, or a credential fingerprint).
 * @param load - Starts the request.
 * @returns The loaded value.
 */
export async function refresh<T>(
  slot: CacheSlot<T>,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  if (slot.pending?.key === key) return slot.pending.promise
  const pending = { key, promise: load() }
  slot.pending = pending
  try {
    const value = await pending.promise
    // A newer request for another key has taken the slot over: keep its result.
    if (slot.pending === pending) slot.value = value
    return value
  } finally {
    if (slot.pending === pending) slot.pending = null
  }
}

/**
 * The effective settings after normalization.
 */
export interface ResolvedAuth0Settings {
  /** The bare, lower-cased issuing host, e.g. `dev-abc123.us.auth0.com`. */
  domain: string | undefined
  /** The audience tokens must carry, when one is required. */
  audience: string | undefined
  /** Client id of the Machine to Machine application. */
  clientId: string | undefined
  /** Client secret of the Machine to Machine application. */
  clientSecret: string | undefined
  /** Where requests are sent, without a trailing slash. Always set when `domain` is. */
  baseUrl: string | undefined
  /** The audience requested for Management API tokens. Always set when `domain` is. */
  managementAudience: string | undefined
}

/**
 * Trims a setting, treating an empty or blank value as unset.
 * @param value - The raw value.
 * @returns The trimmed value, or `undefined`.
 */
const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Reduces a domain setting to its bare host: `https://Tenant.us.auth0.com/`
 * and `tenant.us.auth0.com` are the same tenant.
 * @param value - The trimmed domain setting.
 * @returns The lower-cased host, or `undefined` when nothing is left.
 */
const toHost = (value: string | undefined): string | undefined => {
  if (!value) return undefined
  const host = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0]
  return host ? host.toLowerCase() : undefined
}

/**
 * Resolves the effective settings: explicit `configureAuth0()` values first,
 * then environment variables. Called on every operation, never at module
 * load — so env vars set after import are picked up.
 * @returns The normalized settings.
 */
export const resolveSettings = (): ResolvedAuth0Settings => {
  const env = process.env
  const { settings } = state
  const domain = toHost(clean(settings.domain) ?? clean(env.AUTH0_DOMAIN))
  const baseUrl = (clean(settings.baseUrl) ?? clean(env.AUTH0_BASE_URL))?.replace(/\/+$/, '')
  return {
    domain,
    audience: clean(settings.audience) ?? clean(env.AUTH0_AUDIENCE),
    clientId: clean(settings.clientId) ?? clean(env.AUTH0_CLIENT_ID),
    clientSecret: clean(settings.clientSecret) ?? clean(env.AUTH0_CLIENT_SECRET),
    baseUrl: baseUrl || (domain ? AUTH0_DEFAULT_BASE_URL.replace('{domain}', domain) : undefined),
    managementAudience:
      clean(settings.managementAudience) ?? (domain ? `https://${domain}/api/v2/` : undefined),
  }
}
