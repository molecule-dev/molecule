/**
 * 1Password Connect wire types and provider options.
 *
 * @module
 */

import type { SecretsProvider } from '@molecule/api-secrets'

/**
 * Options for `createOnePasswordProvider()`. Every connection option
 * falls back to its environment variable, read on EACH call (never at import
 * time), so values a secrets loader puts in `process.env` after startup apply.
 */
export interface OnePasswordProviderOptions {
  /**
   * Connect server URL, e.g. `http://localhost:8080`. The API is called at
   * `<host>/v1` (a trailing `/v1` on the host is accepted). Falls back to
   * `OP_CONNECT_HOST`.
   */
  host?: string

  /**
   * Full API base URL, e.g. `https://secrets.example.com/connect/v1`; wins over
   * `host`. Falls back to `OP_CONNECT_BASE_URL`, then to `<host>/v1`.
   */
  baseUrl?: string

  /** Connect access token. Falls back to `OP_CONNECT_TOKEN`. */
  token?: string

  /** Vault ID or exact vault title. Falls back to `OP_CONNECT_VAULT`. */
  vault?: string

  /**
   * How long, in milliseconds, item lists and item values are reused before
   * Connect is asked again. `0` disables caching. Writes made through this
   * provider clear the cache immediately.
   * @default 60000 (1 minute)
   */
  cacheTtl?: number
}

/** A vault as listed by `GET /v1/vaults`. */
export interface OnePasswordVault {
  /** Vault ID. */
  id: string
  /** Vault title. */
  name: string
}

/** An item as listed by `GET /v1/vaults/{vaultId}/items` (no field values). */
export interface OnePasswordItemSummary {
  /** Item ID. */
  id: string
  /** Item title — the secret key this provider maps it to. */
  title: string
  /** Item category (`PASSWORD`, `LOGIN`, `API_CREDENTIAL`, …), when reported. */
  category: string | undefined
  /** `ARCHIVED` or `DELETED` for items that are no longer active; absent otherwise. */
  state: string | undefined
}

/** One field of a full item. */
export interface OnePasswordField {
  /** Field ID (unique within the item). */
  id: string
  /** Human label, when set. */
  label: string | undefined
  /** Field value, when set. */
  value: string | undefined
  /** Field type (`CONCEALED`, `STRING`, …), when reported. */
  type: string | undefined
  /** Built-in role of the field (`PASSWORD`, `USERNAME`, `NOTES`), when it has one. */
  purpose: string | undefined
}

/** A full item as returned by `GET /v1/vaults/{vaultId}/items/{itemId}`. */
export interface OnePasswordItem extends OnePasswordItemSummary {
  /** The item's fields, in Connect's order. */
  fields: OnePasswordField[]
}

/** Connect's error body: `{ "status": 401, "message": "Invalid token signature" }`. */
export interface OnePasswordErrorBody {
  /** The status Connect reported in the body, when present. */
  status: number | undefined
  /** Connect's diagnostic message, when present. */
  message: string | undefined
}

/**
 * The 1Password Connect secrets provider: the full core `SecretsProvider`
 * (with the optional write and sync methods always present) plus vault
 * listing and structured field access.
 */
export interface OnePasswordSecretsProvider extends SecretsProvider {
  /** Provider name, `'1password'`. */
  readonly name: string

  /**
   * Creates the item titled `key` (a Password item) or replaces the value of
   * its value field.
   * @param key - Secret key (the item title).
   * @param value - New secret value.
   */
  set(key: string, value: string): Promise<void>

  /**
   * Deletes the item titled `key`; does nothing when there is none.
   * @param key - Secret key (the item title).
   */
  delete(key: string): Promise<void>

  /**
   * Copies the given secrets into `process.env`. Never throws: a failure is
   * logged (without values) and reported to telemetry.
   * @param keys - Secret keys to copy.
   */
  syncToEnv(keys: string[]): Promise<void>

  /**
   * Lists the secret keys (titles of the active items) in the vault.
   * @returns Unique item titles, sorted.
   */
  list(): Promise<string[]>

  /**
   * Reads every field of the item titled `key`, keyed by field label (or by
   * field ID when the label is empty or already used by an earlier field).
   * @param key - Secret key (the item title).
   * @returns Field values by label/ID, or `undefined` when no item has that title.
   */
  getFields(key: string): Promise<Record<string, string> | undefined>
}
