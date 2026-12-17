/**
 * Infisical secrets provider.
 *
 * Reads the secrets of one Infisical project environment (and folder) through
 * the REST API, caching the whole set for a TTL, and writes single secrets back.
 *
 * @see https://infisical.com/docs/api-reference/endpoints/secrets/list
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type { SecretsProvider } from '@molecule/api-secrets'

import {
  configScope,
  createInfisicalClient,
  type InfisicalRequest,
  isRecord,
  resolveConfig,
  type ResolvedInfisicalConfig,
} from './client.js'
import { InfisicalApiError } from './errors.js'
import type { InfisicalProviderOptions } from './types.js'

const logger = getLogger()

/** The `bond` id reported with `bond.failure` telemetry. */
const BOND = 'secrets-infisical'

/** How long a fetched secret set is reused by default. */
const DEFAULT_CACHE_TTL_MS = 60_000

/** Infisical's raw-secrets collection, relative to the API base URL. */
const SECRETS_PATH = '/v3/secrets/raw'

const INVALID_SECRET_LIST = 'Infisical returned an invalid secret list.'

/**
 * Resolves the effective `fallbackToEnv` policy from an explicit option, then the
 * `INFISICAL_FALLBACK_TO_ENV` env var (read now), defaulting to `true`.
 *
 * @param option - Explicit `fallbackToEnv` from provider options, if any.
 * @returns Whether reads should fall back to `process.env` on an Infisical failure.
 */
function resolveFallbackToEnv(option?: boolean): boolean {
  if (typeof option === 'boolean') return option
  const env = process.env.INFISICAL_FALLBACK_TO_ENV
  if (env === undefined) return true
  return !/^(false|0|no|off)$/i.test(env.trim())
}

/**
 * Whether an error is Infisical explicitly refusing the credential (401) or
 * its permissions (403).
 *
 * @param error - The thrown value.
 * @returns `true` for an access denial.
 */
function isDenial(error: unknown): error is InfisicalApiError {
  return error instanceof InfisicalApiError && (error.status === 401 || error.status === 403)
}

/**
 * Emits `bond.failure` for a failed operation. HTTP errors are classed by
 * status (`InfisicalHttp503`) so an outage and a revoked credential stay
 * separate failure classes.
 *
 * @param operation - The provider operation that failed.
 * @param error - The thrown value.
 */
function trackFailure(operation: string, error: unknown): void {
  if (error instanceof InfisicalApiError) {
    trackBondFailure({
      bond: BOND,
      operation,
      error: { name: `InfisicalHttp${error.status}`, message: error.message },
      detail: error.code,
    })
    return
  }
  trackBondFailure({ bond: BOND, operation, error })
}

/**
 * Copies secrets from one list into the map: shared values first, then
 * personal overrides. A value Infisical hides from this identity removes the
 * key, so an imported value it overrides is never served in its place.
 *
 * @param target - The map being built.
 * @param entries - Raw secret entries from the reply.
 */
function mergeSecrets(target: Record<string, string>, entries: unknown[]): void {
  const personal: Array<{ key: string; value: string; hidden: boolean }> = []
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      typeof entry.secretKey !== 'string' ||
      typeof entry.secretValue !== 'string'
    ) {
      throw new Error(INVALID_SECRET_LIST)
    }
    const item = {
      key: entry.secretKey,
      value: entry.secretValue,
      hidden: entry.secretValueHidden === true,
    }
    if (entry.type === 'personal') {
      personal.push(item)
      continue
    }
    if (item.hidden) delete target[item.key]
    else target[item.key] = item.value
  }
  for (const item of personal) {
    if (item.hidden) delete target[item.key]
    else target[item.key] = item.value
  }
}

/**
 * Validates a list reply and flattens it into a key → value map. Imports are
 * applied in reply order (the bottom-most import wins) and the environment's
 * own secrets override them.
 *
 * @param body - The parsed reply.
 * @param includeImports - Whether imported secrets are served.
 * @returns A null-prototype map of secret values.
 * @throws {Error} When the reply does not have the documented shape (no partial map is kept).
 */
function readSecretList(body: unknown, includeImports: boolean): Record<string, string> {
  if (!isRecord(body) || !Array.isArray(body.secrets)) throw new Error(INVALID_SECRET_LIST)
  const secrets: Record<string, string> = Object.create(null)
  if (includeImports && body.imports !== undefined) {
    if (!Array.isArray(body.imports)) throw new Error(INVALID_SECRET_LIST)
    for (const imported of body.imports) {
      if (!isRecord(imported) || !Array.isArray(imported.secrets)) {
        throw new Error(INVALID_SECRET_LIST)
      }
      mergeSecrets(secrets, imported.secrets)
    }
  }
  mergeSecrets(secrets, body.secrets)
  return secrets
}

/**
 * Rejects a key that cannot name an Infisical secret.
 *
 * @param key - The secret key.
 * @throws {TypeError} When the key is empty.
 */
function assertSecretKey(key: string): void {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new TypeError('An Infisical secret key must be a non-empty string.')
  }
}

/**
 * Creates an Infisical secrets provider. Configuration and credentials are
 * resolved from `options`, else the `INFISICAL_*` environment variables, on
 * every call. Reads share a cached secret set for `cacheTtl`; on a read
 * failure, `get`/`getMany` fall back to `process.env` (logged at `error`,
 * default) or re-throw, per `fallbackToEnv`.
 *
 * @param options - Project, environment, folder, credentials, base URL, cache and fallback options.
 * @returns A `SecretsProvider` with get/getMany/set/delete/isAvailable/syncToEnv backed by Infisical.
 */
export function createInfisicalProvider(options: InfisicalProviderOptions = {}): SecretsProvider {
  const client = createInfisicalClient()

  let cache: { scope: string; secrets: Record<string, string>; at: number } | undefined
  let generation = 0
  let lastDenial: InfisicalApiError | undefined
  let accessDenied = false

  /** Drops the cached set and stops in-flight reads from refilling it. */
  function invalidate(): void {
    cache = undefined
    generation++
  }

  /**
   * Sends one request, recording explicit denials. While access is denied, and
   * for any request that overlapped a new denial, the denial is what surfaces.
   */
  async function send(
    config: ResolvedInfisicalConfig,
    request: InfisicalRequest,
  ): Promise<unknown> {
    const observedDenial = lastDenial
    let body: unknown
    try {
      body = await client.send(config, request)
    } catch (error) {
      if (isDenial(error)) {
        lastDenial = error
        accessDenied = true
        invalidate()
        throw error
      }
      throw lastDenial && (accessDenied || lastDenial !== observedDenial) ? lastDenial : error
    }
    // A reply that began before a denial is never served, even after recovery.
    if (lastDenial && lastDenial !== observedDenial) throw lastDenial
    accessDenied = false
    return body
  }

  /** Reads the secret set, reusing a cached set for ordinary reads. */
  async function loadSecrets(reuseCache: boolean): Promise<Record<string, string>> {
    const config = resolveConfig(options)
    const scope = configScope(config)
    const ttl = options.cacheTtl ?? DEFAULT_CACHE_TTL_MS
    if (reuseCache && cache?.scope === scope && Date.now() - cache.at < ttl) return cache.secrets
    const includeImports = options.includeImports ?? true
    const startGeneration = generation
    const body = await send(config, {
      method: 'GET',
      path: SECRETS_PATH,
      readBody: true,
      query: {
        workspaceId: config.projectId,
        environment: config.environment,
        secretPath: config.secretPath,
        expandSecretReferences: String(options.expandSecretReferences ?? true),
        include_imports: String(includeImports),
      },
    })
    const secrets = readSecretList(body, includeImports)
    if (generation === startGeneration) cache = { scope, secrets, at: Date.now() }
    return secrets
  }

  /** Runs one operation, emitting `bond.failure` once if it fails. */
  async function tracked<T>(operation: string, task: () => Promise<T>): Promise<T> {
    try {
      return await task()
    } catch (error) {
      trackFailure(operation, error)
      throw error
    }
  }

  /** Applies the fallback policy to a failed read. */
  function fallbackValues(
    operation: 'get' | 'getMany',
    keys: string[],
    error: unknown,
  ): Record<string, string | undefined> {
    if (accessDenied || isDenial(error)) throw error
    if (!resolveFallbackToEnv(options.fallbackToEnv)) {
      // Fail closed: never serve a possibly-stale env value as if it were the vault value.
      logger.error(`Infisical ${operation}() failed and fallbackToEnv is disabled.`, { error })
      throw error
    }
    logger.error(
      `Infisical ${operation}() failed; falling back to process.env (values may be stale or wrong).`,
      { error },
    )
    const result: Record<string, string | undefined> = Object.create(null)
    for (const key of keys) {
      result[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined
    }
    return result
  }

  /** The body fields that scope a write to the configured project, environment and folder. */
  function scopeBody(config: ResolvedInfisicalConfig): Record<string, string> {
    return {
      workspaceId: config.projectId,
      environment: config.environment,
      secretPath: config.secretPath,
      type: 'shared',
    }
  }

  /** Path of one secret. */
  function secretPathFor(key: string): string {
    return `${SECRETS_PATH}/${encodeURIComponent(key)}`
  }

  return {
    name: 'infisical',

    async get(key: string): Promise<string | undefined> {
      try {
        const secrets = await tracked('get', () => loadSecrets(true))
        return secrets[key]
      } catch (error) {
        return fallbackValues('get', [key], error)[key]
      }
    },

    async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
      try {
        const secrets = await tracked('getMany', () => loadSecrets(true))
        const result: Record<string, string | undefined> = Object.create(null)
        for (const key of keys) result[key] = secrets[key]
        return result
      } catch (error) {
        return fallbackValues('getMany', keys, error)
      }
    },

    async set(key: string, value: string): Promise<void> {
      assertSecretKey(key)
      await tracked('set', async () => {
        const config = resolveConfig(options)
        const request = {
          path: secretPathFor(key),
          body: { ...scopeBody(config), secretValue: value },
        }
        try {
          try {
            await send(config, { ...request, method: 'PATCH' })
          } catch (error) {
            // Infisical updates and creates separately: a missing secret is created.
            if (!(error instanceof InfisicalApiError && error.status === 404)) throw error
            await send(config, { ...request, method: 'POST' })
          }
        } finally {
          // Even a failed write may have landed (a timeout after Infisical applied it).
          invalidate()
        }
      })
    },

    async delete(key: string): Promise<void> {
      assertSecretKey(key)
      await tracked('delete', async () => {
        const config = resolveConfig(options)
        try {
          await send(config, {
            method: 'DELETE',
            path: secretPathFor(key),
            body: scopeBody(config),
          })
        } finally {
          invalidate()
        }
      })
    },

    async isAvailable(): Promise<boolean> {
      try {
        await tracked('isAvailable', () => loadSecrets(false))
        return true
      } catch (_error) {
        // Best-effort probe: any failure (already reported) means Infisical is unavailable.
        return false
      }
    },

    async syncToEnv(keys: string[]): Promise<void> {
      try {
        const secrets = await tracked('syncToEnv', () => loadSecrets(true))
        for (const key of keys) {
          const value = secrets[key]
          if (value !== undefined) process.env[key] = value
        }
      } catch (error) {
        logger.warn('Failed to sync secrets from Infisical:', error)
      }
    },
  }
}

/**
 * Default Infisical provider. It captures nothing at import time: every call
 * reads the `INFISICAL_*` environment variables, so secrets loaded into
 * `process.env` after import (a `.env` loader) are used.
 */
export const provider: SecretsProvider = createInfisicalProvider()
