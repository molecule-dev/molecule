/**
 * 1Password Connect secrets provider.
 *
 * Each secret is one item in the configured vault, titled with the secret's
 * key. Values are read through a self-hosted 1Password Connect server's REST
 * API with the global `fetch`.
 *
 * @see https://developer.1password.com/docs/connect/api-reference/
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'

import type { OnePasswordConnection } from './client.js'
import {
  connectRequest,
  parseItem,
  parseItemSummaries,
  parseVaults,
  resolveConnection,
} from './client.js'
import {
  OnePasswordApiError,
  OnePasswordConfigError,
  OnePasswordLookupError,
  OnePasswordNetworkError,
  OnePasswordResponseError,
} from './errors.js'
import type {
  OnePasswordField,
  OnePasswordItem,
  OnePasswordItemSummary,
  OnePasswordProviderOptions,
  OnePasswordSecretsProvider,
} from './types.js'

const logger = getLogger()

/** Bond id used in `bond.failure` telemetry. */
const BOND = 'secrets-1password'

/** Default cache lifetime: one minute. */
const DEFAULT_CACHE_TTL_MS = 60_000

/** A cached value and when it was stored. */
interface Timed<T> {
  value: T
  at: number
}

/** The vault's active items, with the vault ID they were listed from. */
interface VaultItems {
  vaultId: string
  items: OnePasswordItemSummary[]
}

/** Which field of an item holds the secret's value. */
type ValueField =
  { kind: 'field'; field: OnePasswordField } | { kind: 'none' } | { kind: 'ambiguous' }

/**
 * Picks the field that holds an item's secret value: the field whose
 * purpose is `PASSWORD`, else the field whose ID or label is `credential`
 * (API Credential items), else the only field that has a value, else the
 * item's only field.
 * @param fields - The item's fields.
 * @returns The chosen field, `none` (no field holds a value), or `ambiguous`.
 */
function selectValueField(fields: OnePasswordField[]): ValueField {
  const password = fields.find((field) => field.purpose === 'PASSWORD')
  if (password) return { kind: 'field', field: password }
  const credential = fields.find(
    (field) => field.id === 'credential' || field.label === 'credential',
  )
  if (credential) return { kind: 'field', field: credential }
  const filled = fields.filter((field) => field.value !== undefined && field.value !== '')
  if (filled.length === 1) return { kind: 'field', field: filled[0] }
  if (filled.length > 1) return { kind: 'ambiguous' }
  if (fields.length === 1) return { kind: 'field', field: fields[0] }
  return { kind: 'none' }
}

/**
 * The error for an item whose value field cannot be chosen.
 * @param key - The secret key (item title).
 * @returns The lookup error.
 */
function ambiguousItemError(key: string): OnePasswordLookupError {
  return new OnePasswordLookupError(
    `1Password item "${key}" has several fields and no password or credential field, so ` +
      `its secret value is ambiguous. Read it with getFields("${key}"), or keep the value in ` +
      'a password field.',
  )
}

/**
 * Maps an item's fields to `label -> value`, falling back to the field ID
 * when the label is empty or already taken by an earlier field. Fields
 * without a value are skipped.
 * @param fields - The item's fields.
 * @returns Field values keyed by label or ID (a null-prototype object).
 */
function mapFields(fields: OnePasswordField[]): Record<string, string> {
  const result: Record<string, string> = Object.create(null)
  for (const field of fields) {
    if (field.value === undefined) continue
    const name = field.label && !Object.hasOwn(result, field.label) ? field.label : field.id
    if (!Object.hasOwn(result, name)) result[name] = field.value
  }
  return result
}

/**
 * Escapes a JSON Pointer segment (RFC 6901).
 * @param segment - The raw segment (a field ID).
 * @returns The escaped segment.
 */
const pointerSegment = (segment: string): string => segment.replace(/~/g, '~0').replace(/\//g, '~1')

/**
 * Builds the credential-free error value sent to telemetry. Connect's own
 * text never leaves the process: HTTP failures are reported by status only,
 * and errors this package did not construct are reported by name only.
 * @param error - The thrown value.
 * @returns A value safe to pass to `trackBondFailure`.
 */
function telemetryError(error: unknown): Error | { name: string } {
  if (error instanceof OnePasswordApiError) {
    return Object.assign(
      new Error(`1Password Connect returned HTTP ${error.status} (${error.code}).`),
      { name: `OnePasswordHttp${error.status}` },
    )
  }
  if (
    error instanceof OnePasswordNetworkError ||
    error instanceof OnePasswordResponseError ||
    error instanceof OnePasswordLookupError ||
    error instanceof OnePasswordConfigError
  ) {
    return error
  }
  if (error instanceof Error && 'errorKey' in error && error.errorKey === 'config.notConfigured') {
    return Object.assign(new Error(error.message), { name: 'OnePasswordNotConfigured' })
  }
  return { name: error instanceof Error ? error.name : 'unknown' }
}

/**
 * Creates a 1Password Connect secrets provider. Each secret is the item in
 * the vault titled with the secret's key; its value is the item's password
 * field (or `credential` field, or only filled field). Item lists and values
 * are cached for `cacheTtl`; writes through this provider clear the cache.
 * Reads fail closed: a missing setting, Connect error or ambiguous item
 * throws instead of falling back to `process.env`.
 * @param options - Connection overrides and cache TTL. Unset connection options are read from `OP_CONNECT_HOST` / `OP_CONNECT_BASE_URL`, `OP_CONNECT_TOKEN` and `OP_CONNECT_VAULT` on every call.
 * @returns A provider implementing every `SecretsProvider` method plus `list()` and `getFields()`.
 */
export function createOnePasswordProvider(
  options: OnePasswordProviderOptions = {},
): OnePasswordSecretsProvider {
  const ttl = options.cacheTtl ?? DEFAULT_CACHE_TTL_MS
  const cacheTtl = Number.isFinite(ttl) && ttl > 0 ? ttl : 0

  let scope = ''
  let generation = 0
  let vaultCache: Timed<string> | undefined
  let itemsCache: Timed<VaultItems> | undefined
  const itemCache = new Map<string, Timed<OnePasswordItem>>()

  /** Drops every cached value and stops in-flight reads from caching theirs. */
  function clearCache(): void {
    vaultCache = undefined
    itemsCache = undefined
    itemCache.clear()
    generation++
  }

  /**
   * Whether a cache entry may still be served.
   * @param entry - The cached entry, if any.
   * @returns `true` while the entry is younger than the TTL.
   */
  function isFresh<T>(entry: Timed<T> | undefined): entry is Timed<T> {
    return entry !== undefined && cacheTtl > 0 && Date.now() - entry.at < cacheTtl
  }

  /**
   * Resolves this call's settings and drops cached data from other settings.
   * @returns The connection for this call.
   */
  function connect(): OnePasswordConnection {
    const connection = resolveConnection(options)
    const next = `${connection.baseUrl}\n${connection.vault}\n${connection.token}`
    if (next !== scope) {
      clearCache()
      scope = next
    }
    return connection
  }

  /**
   * Sends a request, clearing the cache when Connect rejects the token or
   * reports the vault or item gone.
   * @param connection - The call's connection.
   * @param path - API path below the base URL.
   * @param request - Method, body and values to redact.
   * @returns The parsed response body.
   */
  async function call(
    connection: OnePasswordConnection,
    path: string,
    request?: Parameters<typeof connectRequest>[2],
  ): Promise<unknown> {
    try {
      return await connectRequest(connection, path, request)
    } catch (error) {
      if (error instanceof OnePasswordApiError && [401, 403, 404].includes(error.status)) {
        clearCache()
      }
      throw error
    }
  }

  /**
   * Resolves `OP_CONNECT_VAULT` (an ID or exact title) to a vault ID.
   * @param connection - The call's connection.
   * @param useCache - Whether a cached resolution may be served.
   * @returns The vault ID.
   */
  async function resolveVaultId(
    connection: OnePasswordConnection,
    useCache: boolean,
  ): Promise<string> {
    if (useCache && isFresh(vaultCache)) return vaultCache.value
    const startedAt = generation
    const vaults = parseVaults(await call(connection, '/vaults'))
    const byId = vaults.find((vault) => vault.id === connection.vault)
    const byTitle = vaults.filter((vault) => vault.name === connection.vault)
    if (!byId && byTitle.length > 1) {
      throw new OnePasswordLookupError(
        `${byTitle.length} 1Password vaults are titled "${connection.vault}". Set ` +
          'OP_CONNECT_VAULT to the vault ID instead.',
      )
    }
    const vault = byId ?? byTitle[0]
    if (!vault) {
      throw new OnePasswordLookupError(
        `No 1Password vault with the ID or title "${connection.vault}" is visible to the ` +
          'Connect token. Check OP_CONNECT_VAULT and the vaults the token can access.',
      )
    }
    if (startedAt === generation) vaultCache = { value: vault.id, at: Date.now() }
    return vault.id
  }

  /**
   * Lists the vault's active items.
   * @param connection - The call's connection.
   * @param useCache - Whether cached lists and vault IDs may be served.
   * @returns The vault ID and its active items.
   */
  async function listItems(
    connection: OnePasswordConnection,
    useCache: boolean,
  ): Promise<VaultItems> {
    if (useCache && isFresh(itemsCache)) return itemsCache.value
    const startedAt = generation
    const vaultId = await resolveVaultId(connection, useCache)
    const body = await call(connection, `/vaults/${encodeURIComponent(vaultId)}/items`)
    const items = parseItemSummaries(body).filter((item) => item.state === undefined)
    const value = { vaultId, items }
    if (startedAt === generation) itemsCache = { value, at: Date.now() }
    return value
  }

  /**
   * Fetches one full item.
   * @param connection - The call's connection.
   * @param vaultId - The vault ID.
   * @param itemId - The item ID.
   * @param useCache - Whether a cached item may be served.
   * @returns The item with its fields.
   */
  async function fetchItem(
    connection: OnePasswordConnection,
    vaultId: string,
    itemId: string,
    useCache: boolean,
  ): Promise<OnePasswordItem> {
    const cacheKey = `${vaultId}/${itemId}`
    const cached = itemCache.get(cacheKey)
    if (useCache && isFresh(cached)) return cached.value
    const startedAt = generation
    const path = `/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(itemId)}`
    const item = parseItem(await call(connection, path))
    if (startedAt === generation) itemCache.set(cacheKey, { value: item, at: Date.now() })
    return item
  }

  /**
   * Finds the single active item titled `key`.
   * @param items - The vault's active items.
   * @param key - The secret key.
   * @returns The item summary, or `undefined` when none has that title.
   */
  function findItem(
    items: OnePasswordItemSummary[],
    key: string,
  ): OnePasswordItemSummary | undefined {
    const matches = items.filter((item) => item.title === key)
    if (matches.length > 1) {
      throw new OnePasswordLookupError(
        `${matches.length} items in the 1Password vault are titled "${key}". Delete or ` +
          'rename the duplicates so the secret has one value.',
      )
    }
    return matches[0]
  }

  /**
   * Runs a read against cached data, retrying once with fresh data when an
   * item or vault from the cache has since disappeared (404).
   * @param read - The read, given whether it may use the cache.
   * @returns The read's result.
   */
  async function withFreshRetry<T>(read: (useCache: boolean) => Promise<T>): Promise<T> {
    try {
      return await read(true)
    } catch (error) {
      if (error instanceof OnePasswordApiError && error.status === 404) return read(false)
      throw error
    }
  }

  /**
   * Reads the full items for the given keys (each looked up by title).
   * @param keys - Secret keys.
   * @param useCache - Whether cached data may be served.
   * @returns Each key's item, or `undefined` when no item has that title.
   */
  async function readItems(
    keys: string[],
    useCache: boolean,
  ): Promise<(OnePasswordItem | undefined)[]> {
    const connection = connect()
    const { vaultId, items } = await listItems(connection, useCache)
    // Resolve every title first, so a duplicate-title error never strands a started fetch.
    const summaries = keys.map((key) => findItem(items, key))
    const pending = new Map<string, Promise<OnePasswordItem>>()
    for (const summary of summaries) {
      if (summary && !pending.has(summary.id)) {
        pending.set(summary.id, fetchItem(connection, vaultId, summary.id, useCache))
      }
    }
    return Promise.all(summaries.map((summary) => summary && pending.get(summary.id)))
  }

  /**
   * Reads secret values for the given keys.
   * @param keys - Secret keys.
   * @returns Values by key (a null-prototype object); `undefined` when unset.
   */
  async function readValues(keys: string[]): Promise<Record<string, string | undefined>> {
    const found = await withFreshRetry((useCache) => readItems(keys, useCache))
    const result: Record<string, string | undefined> = Object.create(null)
    keys.forEach((key, index) => {
      const item = found[index]
      if (!item) {
        result[key] = undefined
        return
      }
      const choice = selectValueField(item.fields)
      if (choice.kind === 'ambiguous') throw ambiguousItemError(key)
      result[key] = choice.kind === 'field' ? choice.field.value : undefined
    })
    return result
  }

  /**
   * Runs one provider operation, reporting any failure to telemetry (once,
   * without secret values) before rethrowing it.
   * @param operation - The operation name.
   * @param run - The operation.
   * @returns The operation's result.
   */
  async function tracked<T>(operation: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run()
    } catch (error) {
      trackBondFailure({
        bond: BOND,
        operation,
        error: telemetryError(error),
        ...(error instanceof OnePasswordApiError ? { detail: `status ${error.status}` } : {}),
      })
      throw error
    }
  }

  /**
   * Creates the item titled `key`, or writes `value` into its value field.
   * @param key - The secret key.
   * @param value - The new value.
   */
  async function write(key: string, value: string): Promise<void> {
    const connection = connect()
    // Writes always look the item up fresh, so a stale list never creates a duplicate.
    const { vaultId, items } = await listItems(connection, false)
    const existing = findItem(items, key)
    const vaultPath = `/vaults/${encodeURIComponent(vaultId)}/items`
    try {
      if (!existing) {
        await call(connection, vaultPath, {
          method: 'POST',
          sensitive: [value],
          body: {
            vault: { id: vaultId },
            title: key,
            category: 'PASSWORD',
            fields: [
              { id: 'password', type: 'CONCEALED', purpose: 'PASSWORD', label: 'password', value },
            ],
          },
        })
        return
      }
      const item = await fetchItem(connection, vaultId, existing.id, false)
      const choice = selectValueField(item.fields)
      let patch: unknown[]
      if (choice.kind === 'field') {
        patch = [
          {
            op: choice.field.value === undefined ? 'add' : 'replace',
            path: `/fields/${pointerSegment(choice.field.id)}/value`,
            value,
          },
        ]
      } else if (item.fields.length === 0) {
        patch = [
          { op: 'add', path: '/fields', value: { type: 'CONCEALED', label: 'password', value } },
        ]
      } else {
        throw ambiguousItemError(key)
      }
      await call(connection, `${vaultPath}/${encodeURIComponent(existing.id)}`, {
        method: 'PATCH',
        sensitive: [value],
        body: patch,
      })
    } finally {
      // Invalidate even after a failed write: Connect may have applied part of it.
      clearCache()
    }
  }

  return {
    name: '1password',

    async get(key: string): Promise<string | undefined> {
      return tracked('get', async () => (await readValues([key]))[key])
    },

    async getMany(keys: string[]): Promise<Record<string, string | undefined>> {
      return tracked('getMany', () => readValues(keys))
    },

    async set(key: string, value: string): Promise<void> {
      await tracked('set', () => write(key, value))
    },

    async delete(key: string): Promise<void> {
      await tracked('delete', async () => {
        const connection = connect()
        const { vaultId, items } = await listItems(connection, false)
        const existing = findItem(items, key)
        if (!existing) return
        const path = `/vaults/${encodeURIComponent(vaultId)}/items/${encodeURIComponent(existing.id)}`
        try {
          await call(connection, path, { method: 'DELETE' })
        } finally {
          clearCache()
        }
      })
    },

    async list(): Promise<string[]> {
      return tracked('list', async () => {
        const { items } = await withFreshRetry((useCache) => listItems(connect(), useCache))
        return [...new Set(items.map((item) => item.title))].sort()
      })
    },

    async getFields(key: string): Promise<Record<string, string> | undefined> {
      return tracked('getFields', async () => {
        const [item] = await withFreshRetry((useCache) => readItems([key], useCache))
        return item ? mapFields(item.fields) : undefined
      })
    },

    async isAvailable(): Promise<boolean> {
      try {
        // A fresh vault lookup proves the host, the token and access to the vault.
        await tracked('isAvailable', () => resolveVaultId(connect(), false))
        return true
      } catch (_error) {
        // Best-effort probe — the failure was already reported to telemetry.
        return false
      }
    },

    async syncToEnv(keys: string[]): Promise<void> {
      try {
        const values = await tracked('syncToEnv', () => readValues(keys))
        for (const key of keys) {
          const value = values[key]
          if (value !== undefined) process.env[key] = value
        }
      } catch (error) {
        // Error messages never contain secret values, so the error is safe to log.
        logger.warn('Failed to sync secrets from 1Password:', error)
      }
    },
  }
}

/**
 * Default 1Password Connect provider. Safe to create at import time: the
 * connection settings are read from the environment on every call.
 */
export const provider: OnePasswordSecretsProvider = createOnePasswordProvider()
