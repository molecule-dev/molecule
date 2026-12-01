/**
 * Doppler secrets provider.
 *
 * Retrieves secrets from Doppler using their API or CLI.
 *
 * @see https://docs.doppler.com/docs/api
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

const logger = getLogger()

const DOPPLER_API_URL = 'https://api.doppler.com/v3'
const REQUEST_TIMEOUT_MS = 10_000

/** Identifies an explicit denial independently of concurrent recovery. */
class DopplerAccessDenied extends Error {}

/**
 * Options for doppler provider.
 */
export interface DopplerProviderOptions {
  /**
   * Doppler service token.
   * If not provided, reads from DOPPLER_TOKEN env var.
   */
  token?: string

  /**
   * Doppler project name.
   * Required if using a personal token instead of service token.
   */
  project?: string

  /**
   * Doppler config/environment name.
   * Required if using a personal token instead of service token.
   */
  config?: string

  /**
   * Cache TTL in milliseconds.
   * @default 60000 (1 minute)
   */
  cacheTtl?: number

  /**
   * When a Doppler fetch fails (missing token, network or service error), whether
   * to fall back to `process.env` for reads (`get`/`getMany`).
   *
   * - `true` (**default**) — return the `process.env` value. Resilient (env is a
   *   legitimate secondary source, e.g. after `syncToEnv`), but the returned value
   *   may be STALE or WRONG relative to Doppler. The fallback is always logged at
   *   `error` severity so an outage/misconfig is visible — never silent.
   * - `false` — do NOT fall back; RE-THROW the Doppler error so callers get an
   *   explicit, hard failure instead of a possibly-wrong secret. Use this where a
   *   stale/wrong secret is worse than a hard failure.
   *
   * Defaults from the `DOPPLER_FALLBACK_TO_ENV` env var (set to `false`/`0`/`no`/`off`
   * to disable) when unset here, else `true`.
   * A 401 or 403 disables fallback until Doppler authorizes a request.
   */
  fallbackToEnv?: boolean
}

/**
 * Resolves the effective `fallbackToEnv` policy from an explicit option, then the
 * `DOPPLER_FALLBACK_TO_ENV` env var, defaulting to `true`.
 *
 * @param option - Explicit `fallbackToEnv` from provider options, if any.
 * @returns Whether reads should fall back to `process.env` on a Doppler failure.
 */
function resolveFallbackToEnv(option?: boolean): boolean {
  if (typeof option === 'boolean') return option
  const env = process.env.DOPPLER_FALLBACK_TO_ENV
  if (env === undefined) return true
  return !/^(false|0|no|off)$/i.test(env)
}

/**
 * Creates a Doppler secrets provider that fetches secrets from the Doppler API.
 * Caches secrets for the configured TTL. On a fetch failure, reads either fall
 * back to `process.env` (logged at `error` — default) or re-throw, per `fallbackToEnv`.
 * @param options - Doppler connection options (token, project, config, cache TTL, fallbackToEnv). Falls back to `DOPPLER_TOKEN` env var.
 * @returns A `SecretsProvider` with get/set/delete/syncToEnv backed by Doppler.
 */
export function createDopplerProvider(options: DopplerProviderOptions = {}): SecretsProvider {
  const token = options.token ?? process.env.DOPPLER_TOKEN
  const cacheTtl = options.cacheTtl ?? 60000
  const fallbackToEnv = resolveFallbackToEnv(options.fallbackToEnv)

  let secretsCache: Record<string, string> | null = null
  let cacheTime = 0
  let cacheGeneration = 0
  let lastDenial: DopplerAccessDenied | undefined
  let accessDenied = false

  /** Records a credential-free failure at the originating Doppler operation. */
  function failure(operation: string, message: string): Error {
    const error = new Error(message)
    trackBondFailure({ bond: 'secrets-doppler', operation, error })
    return error
  }

  /** Issues one authenticated request without forwarding credentials or bodies on redirects. */
  async function request(operation: string, url: URL, init: RequestInit = {}): Promise<Response> {
    const observedDenial = lastDenial
    if (!token) {
      throw failure(
        operation,
        t('secrets.doppler.error.tokenNotConfigured', undefined, {
          defaultValue: 'Doppler token not configured. Set DOPPLER_TOKEN or pass token option.',
        }),
      )
    }

    let response: Response
    try {
      response = await fetch(url.toString(), {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      })
    } catch (_error) {
      // Fetch errors can include the raw Authorization field if it is malformed.
      const error = failure(operation, 'Doppler network request failed.')
      throw accessDenied || lastDenial !== observedDenial ? lastDenial : error
    }
    if (!response.ok || init.method) {
      void response.body?.cancel().catch((_error) => {
        /* Discard an unused reply body without changing the operation outcome. */
      })
    }
    if (!response.ok) {
      const message = t(
        'secrets.doppler.error.apiError',
        { status: String(response.status), error: '' },
        { defaultValue: 'Doppler API error: {{status}} {{error}}' },
      ).trim()
      if (response.status === 401 || response.status === 403) {
        lastDenial = new DopplerAccessDenied(message)
        accessDenied = true
        secretsCache = null
        cacheGeneration++
        trackBondFailure({ bond: 'secrets-doppler', operation, error: lastDenial })
        throw lastDenial
      }
      const error = failure(operation, message)
      throw accessDenied || lastDenial !== observedDenial ? lastDenial : error
    }
    if (lastDenial !== observedDenial) throw lastDenial
    accessDenied = false
    return response
  }

  /** Reads the latest secret map, reusing a cached map for ordinary reads. */
  async function fetchSecrets(operation: string): Promise<Record<string, string>> {
    if (operation !== 'isAvailable' && secretsCache && Date.now() - cacheTime < cacheTtl) {
      return secretsCache
    }
    const url = new URL(`${DOPPLER_API_URL}/configs/config/secrets/download`)
    url.searchParams.set('format', 'json')

    if (options.project) {
      url.searchParams.set('project', options.project)
    }
    if (options.config) {
      url.searchParams.set('config', options.config)
    }

    const generation = cacheGeneration
    const observedDenial = lastDenial
    const response = await request(operation, url)
    const data: Record<string, string> = Object.create(null)
    try {
      const body: unknown = await response.json()
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError()
      for (const [key, value] of Object.entries(body)) {
        if (typeof value !== 'string') throw new TypeError()
        data[key] = value
      }
    } catch (_error) {
      const error = failure(operation, 'Doppler returned an invalid secret map.')
      throw lastDenial !== observedDenial ? lastDenial : error
    }

    // Cache the secrets
    if (lastDenial !== observedDenial) throw lastDenial
    if (generation === cacheGeneration) {
      secretsCache = data
      cacheTime = Date.now()
    }

    return data
  }

  /** Updates a single secret and invalidates outstanding and cached reads. */
  async function update(operation: string, key: string, value: string): Promise<void> {
    const url = new URL(`${DOPPLER_API_URL}/configs/config/secrets`)
    await request(operation, url, {
      method: 'POST',
      body: JSON.stringify({
        project: options.project,
        config: options.config,
        secrets: { [key]: value },
      }),
    })
    secretsCache = null
    cacheGeneration++
  }

  return {
    name: 'doppler',

    async get(key: string): Promise<string | undefined> {
      try {
        const secrets = await fetchSecrets('get')
        return secrets[key]
      } catch (error) {
        if (error instanceof DopplerAccessDenied) throw error
        if (!fallbackToEnv) {
          // Fail closed: never serve a possibly-stale/wrong env value as if it
          // were the vault value. Log loudly and re-throw so the caller knows.
          logger.error('Doppler get() failed and fallbackToEnv is disabled.', { error })
          throw error
        }
        // Fall back to process.env — NOT silent: the returned value may be stale
        // or wrong relative to Doppler, so surface the failure at error severity.
        logger.error(
          'Doppler get() failed; falling back to process.env (value may be stale or wrong).',
          { error },
        )
        return Object.hasOwn(process.env, key) ? process.env[key] : undefined
      }
    },

    async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
      try {
        const secrets = await fetchSecrets('getMany')
        const result: Record<string, string | undefined> = Object.create(null)
        for (const key of keys) {
          result[key] = secrets[key]
        }
        return result
      } catch (error) {
        if (error instanceof DopplerAccessDenied) throw error
        if (!fallbackToEnv) {
          logger.error('Doppler getMany() failed and fallbackToEnv is disabled.', { error })
          throw error
        }
        // Fall back to process.env — logged, not silent (see get()).
        logger.error(
          'Doppler getMany() failed; falling back to process.env (values may be stale or wrong).',
          { error },
        )
        const result: Record<string, string | undefined> = Object.create(null)
        for (const key of keys) {
          result[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined
        }
        return result
      }
    },

    async set(key: string, value: string): Promise<void> {
      await update('set', key, value)
    },

    async delete(key: string): Promise<void> {
      // Doppler doesn't have a direct delete - set to empty or use dashboard
      await update('delete', key, '')
    },

    async isAvailable(): Promise<boolean> {
      try {
        await fetchSecrets('isAvailable')
        return true
      } catch (_error) {
        // Best-effort availability probe — a fetch failure just means Doppler is unavailable.
        return false
      }
    },

    async syncToEnv(keys: string[]): Promise<void> {
      try {
        const secrets = await fetchSecrets('syncToEnv')
        for (const key of keys) {
          if (secrets[key] !== undefined) {
            process.env[key] = secrets[key]
          }
        }
      } catch (error) {
        logger.warn('Failed to sync secrets from Doppler:', error)
      }
    },
  }
}

/** Default Doppler provider instance, created with options from environment variables. */
export const provider: SecretsProvider = createDopplerProvider()
