/**
 * Molecule managed-vault secrets provider.
 *
 * Fetches a single app's secrets from molecule.dev's managed, per-app encrypted
 * vault over HTTPS, caches them for a TTL, serves the last-good cache on
 * transient failure (stale-while-error), and only then falls back to
 * `process.env`. The bootstrap token + app id are the only secrets that live in
 * the environment; every other value arrives over the wire.
 *
 * It is also the seam through which credential brokering is delivered: a vault
 * response carrying a `<PROVIDER>_BASE_URL` value points an existing bond at the
 * molecule broker gateway with no app-code change. Brokering is a vault-value
 * decision — this provider passes values through verbatim.
 *
 * @see https://api.molecule.dev/v1/vault
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'
import type { SecretsProvider } from '@molecule/api-secrets'

import type { MoleculeSecretsProviderOptions } from './types.js'

const logger = getLogger()

const DEFAULT_VAULT_URL = 'https://api.molecule.dev/v1/vault'

const CACHE_LIMIT = 1024
const REQUEST_TIMEOUT_MS = 10_000

/** Identifies explicit vault denials even when another request has since recovered. */
class VaultAccessDenied extends Error {}

/**
 * Creates a managed-vault secrets provider that fetches a single app's secrets
 * from molecule.dev's vault, caches them for the TTL, serves stale cache on
 * transient failure, and only then falls back to `process.env`.
 * @param options - Vault connection options. Falls back to `MOLECULE_*` env vars.
 * @returns A `SecretsProvider` with get/getMany/set/delete/isAvailable/syncToEnv backed by the molecule vault.
 */
export function createMoleculeSecretsProvider(
  options: MoleculeSecretsProviderOptions = {},
): SecretsProvider {
  const token = options.token ?? process.env.MOLECULE_VAULT_TOKEN
  const appId = options.appId ?? process.env.MOLECULE_APP_ID
  const vaultUrl = options.vaultUrl ?? process.env.MOLECULE_VAULT_URL ?? DEFAULT_VAULT_URL
  const cacheTtl = options.cacheTtl ?? 60000
  const staleWhileError = options.staleWhileError ?? true

  // Per-key TTL cache. Each requested key gets its OWN entry — the cache is NOT
  // a single "full map" blob. This is what stops a keyed getMany()/get(), whose
  // vault response only ever contains the requested subset, from poisoning
  // UNrequested keys to `undefined`: a key that is simply absent from this map
  // is a cache MISS (must fetch), never a cached `undefined`. An entry whose
  // `value` is `undefined` means the vault was asked for that key and
  // authoritatively does not have it (known-absent) — that is a HIT and is not
  // refetched until its TTL expires.
  let cache = new Map<string, { value: string | undefined; cachedAt: number }>()
  let lastDenial: VaultAccessDenied | undefined
  let accessDenied = false

  /** Records a locally constructed message because fetch and JSON errors can contain secret values. */
  function failure(operation: string, message: string): Error {
    const error = new Error(message)
    trackBondFailure({ bond: 'secrets-molecule', operation, error })
    return error
  }

  /** Authenticates a vault operation and invalidates cached access on an explicit denial. */
  async function request(
    operation: string,
    endpoint: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const observedDenial = lastDenial
    if (!token) {
      throw failure(
        operation,
        t('secrets.molecule.error.tokenNotConfigured', undefined, {
          defaultValue:
            'Molecule vault token not configured. Set MOLECULE_VAULT_TOKEN or pass token option.',
        }),
      )
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    }
    if (appId) {
      headers['X-Molecule-App-Id'] = appId
    }
    let response: Response
    try {
      response = await fetch(endpoint, {
        ...init,
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (_error) {
      // Fetch may include raw header values in exceptions about malformed credentials.
      throw failure(operation, 'Molecule vault network request failed.')
    }
    if (!response.ok || init.method || operation === 'isAvailable') {
      void response.body?.cancel().catch((_error) => {
        /* Discard an unused reply body without changing the operation outcome. */
      })
    }
    if (!response.ok) {
      const message = t(
        'secrets.molecule.error.vaultError',
        { status: String(response.status), error: '' },
        { defaultValue: 'Molecule vault error: {{status}}' },
      )
      if (response.status === 401 || response.status === 403) {
        lastDenial = new VaultAccessDenied(message)
        accessDenied = true
        cache = new Map()
        trackBondFailure({ bond: 'secrets-molecule', operation, error: lastDenial })
        throw lastDenial
      }
      throw failure(operation, message)
    }
    if (lastDenial !== observedDenial) throw lastDenial
    accessDenied = false
    return response
  }

  /**
   * Resolves the requested `keys` to their secret values, hitting the vault only
   * when at least one requested key is missing from the per-key cache or stale.
   * On a successful fetch, ONLY the requested keys are written to the cache (a
   * requested-but-absent key is cached as known-absent) — never any unrequested
   * key, so an unrelated getMany() can never poison a later get(). On failure,
   * when `staleWhileError` is enabled and at least one requested key has a cached
   * value, the stale cache is served (logged `warn`); otherwise the error is
   * rethrown so callers can fall back to `process.env`.
   * @param keys - The exact keys to resolve; the set is requested via `?keys=`.
   * @returns A record of the requested keys to their values (`undefined` if absent).
   */
  async function fetchSecrets(
    keys: string[],
    operation: string,
  ): Promise<Record<string, string | undefined>> {
    const now = Date.now()
    const readCache = cache
    const observedDenial = lastDenial
    const result: Record<string, string | undefined> = Object.create(null)
    if (!keys.length) return result

    // Fast path: serve entirely from cache when EVERY requested key has a fresh
    // (within-TTL) entry. A single missing or stale key forces a refetch — a key
    // that was never fetched is a MISS, not a cached `undefined`.
    const allFresh = keys.every((key) => {
      const entry = cache.get(key)
      return entry !== undefined && now - entry.cachedAt < cacheTtl
    })
    if (allFresh) {
      for (const key of keys) {
        result[key] = cache.get(key)!.value
      }
      return result
    }

    try {
      const query = new URLSearchParams({ keys: keys.join(',') })
      const response = await request(operation, `${vaultUrl}/secrets?${query}`)
      let data: unknown
      try {
        data = await response.json()
      } catch (_error) {
        throw failure(operation, 'Molecule vault returned invalid JSON.')
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw failure(operation, 'Molecule vault returned an invalid secret map.')
      }

      // Cache ONLY the keys we actually requested. The vault's response to a
      // keyed query contains just that subset, so writing anything else would be
      // guessing; and a requested key absent from `data` is authoritatively
      // known-absent — cache it as `undefined` so it isn't refetched within TTL,
      // but NEVER touch an unrequested key.
      for (const key of keys) {
        const value: unknown = Object.hasOwn(data, key)
          ? (data as Record<string, unknown>)[key]
          : undefined
        if (value !== undefined && typeof value !== 'string') {
          throw failure(operation, 'Molecule vault returned an invalid secret value.')
        }
        result[key] = value
      }
      for (const [key, value] of Object.entries(result)) {
        readCache.delete(key)
        readCache.set(key, { value, cachedAt: now })
        if (readCache.size > CACHE_LIMIT) readCache.delete(readCache.keys().next().value!)
      }
      if (lastDenial !== observedDenial) throw lastDenial
      return result
    } catch (error) {
      // Stale-while-error: serve the last-good cached values for the requested
      // keys so a transient vault blip does not brown out a running app. Only
      // when NO requested key has any cached value do we let the error propagate
      // to the caller's process.env fallback.
      if (lastDenial !== observedDenial || accessDenied) throw lastDenial
      if (staleWhileError && keys.some((key) => cache.has(key))) {
        logger.warn('Molecule vault fetch failed, serving stale cache:', error)
        for (const key of keys) {
          const entry = cache.get(key)
          result[key] = entry
            ? entry.value
            : Object.hasOwn(process.env, key)
              ? process.env[key]
              : undefined
        }
        return result
      }
      throw error
    }
  }

  /** Mutates one vault key and invalidates previously cached and in-flight reads. */
  async function update(
    operation: 'set' | 'delete',
    key: string,
    init: RequestInit,
  ): Promise<void> {
    if (!key || key === '.' || key === '..') throw new TypeError('Invalid vault secret key.')
    await request(operation, `${vaultUrl}/secrets/${encodeURIComponent(key)}`, init)
    // In-flight reads may still complete against the previous generation.
    cache = new Map()
  }

  return {
    name: 'molecule',

    async get(key: string): Promise<string | undefined> {
      try {
        // Scope the request to this one key so its cache entry is per-key —
        // a fresh entry for it is a HIT, its absence a MISS that refetches.
        const secrets = await fetchSecrets([key], 'get')
        return secrets[key]
      } catch (error) {
        if (error instanceof VaultAccessDenied) throw error
        // No cache available — fall back to process.env.
        logger.warn('Molecule vault get() failed, falling back to process.env:', error)
        return Object.hasOwn(process.env, key) ? process.env[key] : undefined
      }
    },

    async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
      try {
        // fetchSecrets already scopes its result (and its cache writes) to
        // exactly `keys`, so no unrequested key can be poisoned by this call.
        return await fetchSecrets(keys, 'getMany')
      } catch (error) {
        if (error instanceof VaultAccessDenied) throw error
        // No cache available — fall back to process.env.
        logger.warn('Molecule vault getMany() failed, falling back to process.env:', error)
        const result: Record<string, string | undefined> = Object.create(null)
        for (const key of keys) {
          result[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined
        }
        return result
      }
    },

    async set(key: string, value: string): Promise<void> {
      await update('set', key, {
        method: 'PUT',
        body: JSON.stringify({ value }),
      })
    },

    async delete(key: string): Promise<void> {
      await update('delete', key, { method: 'DELETE' })
    },

    async isAvailable(): Promise<boolean> {
      try {
        // Direct reachability probe — deliberately does NOT read or populate the
        // TTL cache, so a boot-time check always reflects the vault's live state.
        await request('isAvailable', `${vaultUrl}/secrets`)
        return true
      } catch (_error) {
        // Availability probe — any failure means the vault is unreachable; returning
        // false is the correct contract. The actual error is surfaced by get/getMany.
        return false
      }
    },

    async syncToEnv(keys: string[]): Promise<void> {
      try {
        const secrets = await fetchSecrets(keys, 'syncToEnv')
        for (const key of keys) {
          const value = secrets[key]
          if (value !== undefined) {
            // Broker seam: values (including `<PROVIDER>_BASE_URL` gateway
            // pointers) are written verbatim — never rewritten or inspected.
            process.env[key] = value
          }
        }
      } catch (error) {
        logger.warn('Failed to sync secrets from Molecule vault:', error)
      }
    },
  }
}

/** Default provider instance, created from `MOLECULE_*` environment variables. */
export const provider: SecretsProvider = createMoleculeSecretsProvider()
