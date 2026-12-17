/**
 * AWS Secrets Manager secrets provider.
 *
 * Reads and writes secrets through the Secrets Manager JSON API, either one
 * secret per key (named `<prefix><key>`) or every key inside one JSON "bundle"
 * secret, caching reads for a TTL.
 *
 * @see https://docs.aws.amazon.com/secretsmanager/latest/apireference/API_GetSecretValue.html
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type { SecretsProvider } from '@molecule/api-secrets'

import {
  callSecretsManager,
  configScope,
  isRecord,
  resolveConfig,
  type ResolvedAwsSecretsConfig,
} from './client.js'
import { AwsSecretsApiError } from './errors.js'
import type { AwsSecretsProviderOptions, AwsSecretsTarget } from './types.js'

const logger = getLogger()

/** The `bond` id reported with `bond.failure` telemetry. */
const BOND = 'secrets-aws'

/** How long read values are reused by default. */
const DEFAULT_CACHE_TTL_MS = 60_000

/** The most secret IDs one `BatchGetSecretValue` call accepts. */
const BATCH_LIMIT = 20

/** Safety cap on `BatchGetSecretValue` pages for one chunk. */
const MAX_BATCH_PAGES = 20

/** AWS error codes meaning the credentials themselves were rejected. */
const CREDENTIAL_REJECTIONS = new Set([
  'UnrecognizedClientException',
  'InvalidClientTokenId',
  'InvalidSignatureException',
  'SignatureDoesNotMatch',
  'IncompleteSignature',
  'MissingAuthenticationToken',
  'ExpiredTokenException',
  'ExpiredToken',
])

/** AWS error codes sent only after the credentials were accepted. */
const AUTHENTICATED_ERRORS = new Set([
  'ResourceNotFoundException',
  'ResourceExistsException',
  'InvalidRequestException',
  'AccessDeniedException',
])

/** Batch errors after which reads switch to one `GetSecretValue` per secret. */
const BATCH_UNSUPPORTED = new Set(['AccessDeniedException', 'UnknownOperationException'])

/** AWS's message for an operation on a secret that is scheduled for deletion. */
const PENDING_DELETION = /marked for deletion|scheduled for deletion/i

/** A cached per-key read (`undefined` caches "no such secret"). */
interface CachedValue {
  readonly value: string | undefined
  readonly at: number
}

/** The bundle secret's contents, and whether the secret exists. */
interface BundleRead {
  readonly secrets: Record<string, string>
  readonly exists: boolean
}

/**
 * Resolves the effective `fallbackToEnv` policy from an explicit option, then the
 * `AWS_SECRETS_FALLBACK_TO_ENV` env var (read now), defaulting to `true`.
 *
 * @param option - Explicit `fallbackToEnv` from provider options, if any.
 * @returns Whether reads should fall back to `process.env` on a Secrets Manager failure.
 */
function resolveFallbackToEnv(option?: boolean): boolean {
  if (typeof option === 'boolean') return option
  const env = process.env.AWS_SECRETS_FALLBACK_TO_ENV
  if (env === undefined) return true
  return !/^(false|0|no|off)$/i.test(env.trim())
}

/**
 * Whether AWS rejected the credentials themselves (unknown key, bad
 * signature, expired session token).
 *
 * @param error - The thrown value.
 * @returns `true` for a credential rejection.
 */
function isCredentialRejection(error: unknown): error is AwsSecretsApiError {
  return (
    error instanceof AwsSecretsApiError &&
    (error.status === 401 || CREDENTIAL_REJECTIONS.has(error.code ?? ''))
  )
}

/**
 * Whether an error is an access denial: rejected credentials, or an identity
 * whose IAM policy does not allow the operation on that secret.
 *
 * @param error - The thrown value.
 * @returns `true` for an access denial.
 */
function isDenial(error: unknown): error is AwsSecretsApiError {
  return (
    isCredentialRejection(error) ||
    (error instanceof AwsSecretsApiError &&
      (error.status === 403 || error.code === 'AccessDeniedException'))
  )
}

/**
 * Whether an AWS error code and message mean the secret does not exist, or is
 * scheduled for deletion (which reads as deleted).
 *
 * @param code - The AWS error code.
 * @param message - AWS's error message.
 * @returns `true` when the secret is absent.
 */
function isAbsentCode(code: unknown, message: unknown): boolean {
  return (
    code === 'ResourceNotFoundException' ||
    (code === 'InvalidRequestException' &&
      typeof message === 'string' &&
      PENDING_DELETION.test(message))
  )
}

/**
 * Whether an error says the secret does not exist or is scheduled for deletion.
 *
 * @param error - The thrown value.
 * @returns `true` when the secret is absent.
 */
function isAbsent(error: unknown): boolean {
  return error instanceof AwsSecretsApiError && isAbsentCode(error.code, error.body?.message)
}

/**
 * Whether an error is an AWS error with the given code.
 *
 * @param error - The thrown value.
 * @param code - The AWS error code.
 * @returns `true` on a match.
 */
function hasCode(error: unknown, code: string): boolean {
  return error instanceof AwsSecretsApiError && error.code === code
}

/**
 * Emits `bond.failure` for a failed operation. HTTP errors are classed by
 * status (`AwsSecretsHttp400`) with the AWS error code as detail, so an outage
 * and a revoked credential stay separate failure classes.
 *
 * @param operation - The provider operation that failed.
 * @param error - The thrown value.
 */
function trackFailure(operation: string, error: unknown): void {
  if (error instanceof AwsSecretsApiError) {
    trackBondFailure({
      bond: BOND,
      operation,
      error: { name: `AwsSecretsHttp${error.status}`, message: error.message },
      detail: error.code,
    })
    return
  }
  trackBondFailure({ bond: BOND, operation, error })
}

/**
 * The error for a reply that does not have the documented shape.
 *
 * @param target - The operation whose reply was invalid.
 * @returns The error to throw.
 */
function invalidReply(target: AwsSecretsTarget): Error {
  return new Error(`AWS Secrets Manager returned an invalid ${target} response.`)
}

/**
 * Reads the string value from a `GetSecretValue` reply.
 *
 * @param body - The parsed reply.
 * @param secretId - The secret's name or ARN (for the error message; never a value).
 * @returns The secret string.
 * @throws {Error} When the secret holds `SecretBinary` or the reply is invalid.
 */
function readSecretString(body: unknown, secretId: string): string {
  if (isRecord(body)) {
    if (typeof body.SecretString === 'string') return body.SecretString
    if (body.SecretBinary !== undefined) {
      throw new Error(
        `AWS secret "${secretId}" stores SecretBinary; this provider reads only SecretString values.`,
      )
    }
  }
  throw invalidReply('GetSecretValue')
}

/**
 * Parses a bundle secret: a JSON object whose values are strings (numbers and
 * booleans are stringified, like environment variables).
 *
 * @param text - The bundle's `SecretString`.
 * @param secretId - The bundle's name or ARN (for the error message).
 * @returns A null-prototype map of secret values.
 * @throws {Error} When the bundle is not such an object (no partial map is kept, and no value is quoted).
 */
function parseBundle(text: string, secretId: string): Record<string, string> {
  const invalid = new Error(
    `AWS bundle secret "${secretId}" must hold a JSON object of string values (the console's key/value secret type).`,
  )
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    // Intentional: JSON.parse's message quotes the secret text, so only the
    // value-free `invalid` error leaves this function.
    throw invalid
  }
  if (!isRecord(parsed)) throw invalid
  const secrets: Record<string, string> = Object.create(null)
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string') secrets[key] = value
    else if (typeof value === 'number' || typeof value === 'boolean') secrets[key] = String(value)
    else throw invalid
  }
  return secrets
}

/**
 * Copies a bundle without one key.
 *
 * @param secrets - The current bundle.
 * @param key - The key to drop.
 * @returns The new bundle, or `undefined` when the key is not in it.
 */
function without(secrets: Record<string, string>, key: string): Record<string, string> | undefined {
  if (!Object.hasOwn(secrets, key)) return undefined
  const next: Record<string, string> = Object.create(null)
  for (const [name, value] of Object.entries(secrets)) {
    if (name !== key) next[name] = value
  }
  return next
}

/**
 * Rejects a key that cannot name a secret.
 *
 * @param key - The secret key.
 * @throws {TypeError} When the key is empty.
 */
function assertSecretKey(key: string): void {
  if (typeof key !== 'string' || key.trim() === '') {
    throw new TypeError('An AWS Secrets Manager secret key must be a non-empty string.')
  }
}

/**
 * Validates the options that cannot change between calls.
 *
 * @param options - Provider options.
 * @returns The `DeleteSecret` fields chosen by the options.
 * @throws {TypeError} For an invalid `cacheTtl` or deletion setting.
 */
function deleteFields(options: AwsSecretsProviderOptions): Record<string, boolean | number> {
  const { cacheTtl, forceDeleteWithoutRecovery, recoveryWindowInDays } = options
  if (cacheTtl !== undefined && !(Number.isFinite(cacheTtl) && cacheTtl >= 0)) {
    throw new TypeError('cacheTtl must be a non-negative number of milliseconds.')
  }
  if (recoveryWindowInDays === undefined) {
    return forceDeleteWithoutRecovery ? { ForceDeleteWithoutRecovery: true } : {}
  }
  if (forceDeleteWithoutRecovery) {
    throw new TypeError('Pass forceDeleteWithoutRecovery or recoveryWindowInDays, not both.')
  }
  if (
    !Number.isInteger(recoveryWindowInDays) ||
    recoveryWindowInDays < 7 ||
    recoveryWindowInDays > 30
  ) {
    throw new TypeError('recoveryWindowInDays must be a whole number of days from 7 to 30.')
  }
  return { RecoveryWindowInDays: recoveryWindowInDays }
}

/**
 * Creates an AWS Secrets Manager secrets provider. Credentials, region,
 * endpoint, prefix and bundle are resolved from `options`, else the `AWS_*`
 * environment variables, on every call. Reads are cached for `cacheTtl`; on a
 * read failure, `get`/`getMany` fall back to `process.env` (logged at `error`,
 * default) or re-throw, per `fallbackToEnv`.
 *
 * @param options - Credentials, region, endpoint, prefix or bundle, cache, fallback and deletion options.
 * @returns A `SecretsProvider` with get/getMany/set/delete/isAvailable/syncToEnv backed by AWS Secrets Manager.
 * @throws {TypeError} For an invalid `cacheTtl`, `recoveryWindowInDays`, or both deletion options at once.
 */
export function createAwsSecretsProvider(options: AwsSecretsProviderOptions = {}): SecretsProvider {
  const deletePayload = deleteFields(options)
  const cacheTtl = options.cacheTtl ?? DEFAULT_CACHE_TTL_MS

  const keyCache = new Map<string, CachedValue>()
  let keyCacheScope: string | undefined
  let bundleCache: { scope: string; secrets: Record<string, string>; at: number } | undefined
  let generation = 0
  let lastDenial: AwsSecretsApiError | undefined
  let accessDenied = false
  let batchUnsupported = false
  let writeQueue: Promise<unknown> = Promise.resolve()

  /** Drops every cached read and stops in-flight reads from refilling the cache. */
  function invalidate(): void {
    keyCache.clear()
    bundleCache = undefined
    generation++
  }

  /** Whether a cache entry made at `at` is still fresh. */
  function fresh(at: number): boolean {
    return Date.now() - at < cacheTtl
  }

  /**
   * Calls one operation, recording credential rejections. While the
   * credentials stand rejected, and for any call that overlapped a new
   * rejection, the rejection is what surfaces.
   */
  async function send(
    config: ResolvedAwsSecretsConfig,
    target: AwsSecretsTarget,
    payload: Readonly<Record<string, unknown>>,
    sensitive?: readonly string[],
  ): Promise<unknown> {
    const observedDenial = lastDenial
    let body: unknown
    try {
      body = await callSecretsManager(config, target, payload, sensitive)
    } catch (error) {
      if (isCredentialRejection(error)) {
        lastDenial = error
        accessDenied = true
        invalidate()
        throw error
      }
      const authenticated =
        error instanceof AwsSecretsApiError && AUTHENTICATED_ERRORS.has(error.code ?? '')
      if (!authenticated) {
        throw lastDenial && (accessDenied || lastDenial !== observedDenial) ? lastDenial : error
      }
      // AWS accepted the credentials before refusing the operation.
      if (lastDenial && lastDenial !== observedDenial) throw lastDenial
      accessDenied = false
      throw error
    }
    // A reply that began before a rejection is never served, even after recovery.
    if (lastDenial && lastDenial !== observedDenial) throw lastDenial
    accessDenied = false
    return body
  }

  /** Reads one secret per key with `GetSecretValue`; a missing secret is `undefined`. */
  async function getOne(
    config: ResolvedAwsSecretsConfig,
    key: string,
  ): Promise<string | undefined> {
    const secretId = `${config.prefix}${key}`
    try {
      return readSecretString(
        await send(config, 'GetSecretValue', { SecretId: secretId }),
        secretId,
      )
    } catch (error) {
      if (isAbsent(error)) return undefined
      throw error
    }
  }

  /**
   * Reads up to {@link BATCH_LIMIT} keys with `BatchGetSecretValue`, filling
   * `values`. Keys the reply does not settle (per-secret errors other than
   * "not found", binary secrets, unmatched entries) are pushed to `retry`, so
   * one `GetSecretValue` each surfaces the real error.
   */
  async function readBatch(
    config: ResolvedAwsSecretsConfig,
    chunk: string[],
    values: Map<string, string | undefined>,
    retry: string[],
  ): Promise<void> {
    const keysById = new Map(chunk.map((key) => [`${config.prefix}${key}`, key]))
    const secretIds = [...keysById.keys()]
    const pending = new Set(secretIds)
    let nextToken: string | undefined
    let pages = 0
    do {
      const body = await send(config, 'BatchGetSecretValue', {
        SecretIdList: secretIds,
        ...(nextToken ? { NextToken: nextToken } : {}),
      })
      if (!isRecord(body)) throw invalidReply('BatchGetSecretValue')
      const found = body.SecretValues ?? []
      const errors = body.Errors ?? []
      if (!Array.isArray(found) || !Array.isArray(errors)) throw invalidReply('BatchGetSecretValue')
      for (const entry of found) {
        if (!isRecord(entry)) throw invalidReply('BatchGetSecretValue')
        const id = [entry.Name, entry.ARN].find(
          (candidate): candidate is string =>
            typeof candidate === 'string' && pending.has(candidate),
        )
        const key = id === undefined ? undefined : keysById.get(id)
        if (id === undefined || key === undefined || typeof entry.SecretString !== 'string')
          continue
        values.set(key, entry.SecretString)
        pending.delete(id)
      }
      for (const entry of errors) {
        if (!isRecord(entry) || typeof entry.SecretId !== 'string') continue
        const key = keysById.get(entry.SecretId)
        if (key === undefined || !pending.has(entry.SecretId)) continue
        if (isAbsentCode(entry.ErrorCode, entry.Message)) {
          values.set(key, undefined)
          pending.delete(entry.SecretId)
        }
      }
      nextToken = typeof body.NextToken === 'string' && body.NextToken ? body.NextToken : undefined
      pages++
    } while (nextToken && pending.size > 0 && pages < MAX_BATCH_PAGES)
    for (const [secretId, key] of keysById) {
      if (pending.has(secretId)) retry.push(key)
    }
  }

  /** Reads keys in per-key mode: batched when several are needed, one by one otherwise. */
  async function fetchKeys(
    config: ResolvedAwsSecretsConfig,
    keys: string[],
  ): Promise<Map<string, string | undefined>> {
    const values = new Map<string, string | undefined>()
    const retry: string[] = []
    if (keys.length > 1 && !batchUnsupported) {
      for (let start = 0; start < keys.length; start += BATCH_LIMIT) {
        try {
          await readBatch(config, keys.slice(start, start + BATCH_LIMIT), values, retry)
        } catch (error) {
          if (!(error instanceof AwsSecretsApiError && BATCH_UNSUPPORTED.has(error.code ?? ''))) {
            throw error
          }
          // The IAM policy (or an emulator) lacks BatchGetSecretValue: read one by one.
          batchUnsupported = true
          retry.push(...keys.slice(start))
          break
        }
      }
    } else {
      retry.push(...keys)
    }
    const fetched = await Promise.all(retry.map((key) => getOne(config, key)))
    retry.forEach((key, index) => values.set(key, fetched[index]))
    return values
  }

  /** Reads the bundle secret; a missing bundle reads as empty. */
  async function fetchBundle(
    config: ResolvedAwsSecretsConfig,
    secretId: string,
  ): Promise<BundleRead> {
    let body: unknown
    try {
      body = await send(config, 'GetSecretValue', { SecretId: secretId })
    } catch (error) {
      if (isAbsent(error)) return { secrets: Object.create(null), exists: false }
      throw error
    }
    return { secrets: parseBundle(readSecretString(body, secretId), secretId), exists: true }
  }

  /** Reads keys in either mode, reusing fresh cached values when `reuseCache` is set. */
  async function readKeys(
    keys: string[],
    reuseCache: boolean,
  ): Promise<Record<string, string | undefined>> {
    const config = resolveConfig(options)
    const scope = configScope(config)
    const startGeneration = generation
    const result: Record<string, string | undefined> = Object.create(null)

    if (config.bundleSecretId) {
      let secrets: Record<string, string>
      if (reuseCache && bundleCache?.scope === scope && fresh(bundleCache.at)) {
        secrets = bundleCache.secrets
      } else {
        secrets = (await fetchBundle(config, config.bundleSecretId)).secrets
        if (generation === startGeneration) bundleCache = { scope, secrets, at: Date.now() }
      }
      for (const key of keys) result[key] = secrets[key]
      return result
    }

    if (keyCacheScope !== scope) {
      keyCache.clear()
      keyCacheScope = scope
    }
    const missing = new Set<string>()
    for (const key of keys) {
      // No secret is named by an empty key (it would read the bare prefix).
      if (key.trim() === '') {
        result[key] = undefined
        continue
      }
      const cached = reuseCache ? keyCache.get(key) : undefined
      if (cached && fresh(cached.at)) result[key] = cached.value
      else missing.add(key)
    }
    if (missing.size > 0) {
      const fetched = await fetchKeys(config, [...missing])
      const at = Date.now()
      for (const key of missing) {
        const value = fetched.get(key)
        result[key] = value
        if (generation === startGeneration && keyCacheScope === scope) {
          keyCache.set(key, { value, at })
        }
      }
    }
    return result
  }

  /** Writes one secret per key: `PutSecretValue`, creating the secret when it does not exist. */
  async function writeKey(
    config: ResolvedAwsSecretsConfig,
    key: string,
    value: string,
  ): Promise<void> {
    const secretId = `${config.prefix}${key}`
    const put = (): Promise<unknown> =>
      send(
        config,
        'PutSecretValue',
        { SecretId: secretId, SecretString: value, ClientRequestToken: randomUUID() },
        [value],
      )
    try {
      await put()
    } catch (error) {
      if (!hasCode(error, 'ResourceNotFoundException')) throw error
      try {
        await send(
          config,
          'CreateSecret',
          { Name: secretId, SecretString: value, ClientRequestToken: randomUUID() },
          [value],
        )
      } catch (createError) {
        // Another writer created it first: store the value as its new version.
        if (!hasCode(createError, 'ResourceExistsException')) throw createError
        await put()
      }
    }
  }

  /**
   * Read-modify-writes the bundle secret from a fresh read, creating it when it
   * does not exist. `change` returns the new bundle, or `undefined` for no write.
   */
  async function writeBundle(
    config: ResolvedAwsSecretsConfig,
    secretId: string,
    change: (secrets: Record<string, string>) => Record<string, string> | undefined,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await fetchBundle(config, secretId)
      const next = change(current.secrets)
      if (!next) return
      const secretString = JSON.stringify(next)
      const sensitive = [secretString, ...Object.values(next)]
      if (current.exists) {
        await send(
          config,
          'PutSecretValue',
          { SecretId: secretId, SecretString: secretString, ClientRequestToken: randomUUID() },
          sensitive,
        )
        return
      }
      try {
        await send(
          config,
          'CreateSecret',
          { Name: secretId, SecretString: secretString, ClientRequestToken: randomUUID() },
          sensitive,
        )
        return
      } catch (error) {
        // Another writer created the bundle first: merge into theirs once.
        if (attempt > 0 || !hasCode(error, 'ResourceExistsException')) throw error
      }
    }
  }

  /** Runs bundle writes one at a time, so this provider never loses its own updates. */
  function serialized(task: () => Promise<void>): Promise<void> {
    const run = writeQueue.then(task)
    writeQueue = run.catch((_error) => {
      // Intentional: the caller of `run` handles its failure; the queue only orders writes.
    })
    return run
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
      logger.error(`AWS Secrets Manager ${operation}() failed and fallbackToEnv is disabled.`, {
        error,
      })
      throw error
    }
    logger.error(
      `AWS Secrets Manager ${operation}() failed; falling back to process.env (values may be stale or wrong).`,
      { error },
    )
    const result: Record<string, string | undefined> = Object.create(null)
    for (const key of keys) {
      result[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined
    }
    return result
  }

  return {
    name: 'aws-secrets-manager',

    async get(key: string): Promise<string | undefined> {
      try {
        const values = await tracked('get', () => readKeys([key], true))
        return values[key]
      } catch (error) {
        return fallbackValues('get', [key], error)[key]
      }
    },

    async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
      try {
        return await tracked('getMany', () => readKeys(keys, true))
      } catch (error) {
        return fallbackValues('getMany', keys, error)
      }
    },

    async set(key: string, value: string): Promise<void> {
      assertSecretKey(key)
      await tracked('set', async () => {
        const config = resolveConfig(options)
        const bundleId = config.bundleSecretId
        try {
          if (bundleId) {
            await serialized(() =>
              writeBundle(config, bundleId, (secrets) => {
                const next: Record<string, string> = Object.create(null)
                Object.assign(next, secrets)
                next[key] = value
                return next
              }),
            )
          } else {
            await writeKey(config, key, value)
          }
        } finally {
          // Even a failed write may have landed (a timeout after AWS applied it).
          invalidate()
        }
      })
    },

    async delete(key: string): Promise<void> {
      assertSecretKey(key)
      await tracked('delete', async () => {
        const config = resolveConfig(options)
        const bundleId = config.bundleSecretId
        try {
          if (bundleId) {
            await serialized(() =>
              writeBundle(config, bundleId, (secrets) => without(secrets, key)),
            )
            return
          }
          try {
            await send(config, 'DeleteSecret', {
              SecretId: `${config.prefix}${key}`,
              ...deletePayload,
            })
          } catch (error) {
            // Deleting a secret that is gone (or already scheduled for deletion) is done.
            if (!isAbsent(error)) throw error
          }
        } finally {
          invalidate()
        }
      })
    },

    async isAvailable(): Promise<boolean> {
      try {
        await tracked('isAvailable', async () => {
          const config = resolveConfig(options)
          if (config.bundleSecretId) {
            const bundle = await fetchBundle(config, config.bundleSecretId)
            if (!bundle.exists) {
              throw new Error(
                `AWS bundle secret "${config.bundleSecretId}" does not exist or is scheduled for deletion.`,
              )
            }
            return
          }
          const body = await send(config, 'ListSecrets', {
            MaxResults: 1,
            ...(config.prefix ? { Filters: [{ Key: 'name', Values: [config.prefix] }] } : {}),
          })
          if (!isRecord(body) || !Array.isArray(body.SecretList)) throw invalidReply('ListSecrets')
        })
        return true
      } catch (_error) {
        // Best-effort probe: any failure (already reported) means Secrets Manager is unavailable.
        return false
      }
    },

    async syncToEnv(keys: string[]): Promise<void> {
      try {
        const values = await tracked('syncToEnv', () => readKeys(keys, true))
        for (const key of keys) {
          const value = values[key]
          if (value !== undefined) process.env[key] = value
        }
      } catch (error) {
        logger.warn('Failed to sync secrets from AWS Secrets Manager:', error)
      }
    },
  }
}

/**
 * Default AWS Secrets Manager provider. It captures nothing at import time:
 * every call reads the `AWS_*` environment variables, so credentials loaded
 * into `process.env` after import (a `.env` loader) are used.
 */
export const provider: SecretsProvider = createAwsSecretsProvider()
