/**
 * 1Password Connect secrets provider for molecule.dev.
 *
 * Reads and writes secrets in one 1Password vault through a self-hosted
 * 1Password Connect server's REST API (global `fetch`, no SDK). Each secret
 * is the vault item titled with the secret's key; item lists and values are
 * cached for a TTL (default 60 s; writes through the provider clear it).
 *
 * @example
 * ```typescript
 * import { getRequired, setProvider } from '@molecule/api-secrets'
 * import { createOnePasswordProvider, provider } from '@molecule/api-secrets-1password'
 *
 * // OP_CONNECT_HOST, OP_CONNECT_TOKEN and OP_CONNECT_VAULT are read on every call.
 * setProvider(provider)
 *
 * // The value of the item titled STRIPE_SECRET_KEY in the OP_CONNECT_VAULT vault.
 * const stripeKey = await getRequired('STRIPE_SECRET_KEY')
 *
 * // Copy secrets into process.env at startup, for code that reads env directly.
 * await provider.syncToEnv(['DATABASE_URL', 'JWT_SECRET'])
 *
 * // Every field of a structured item (Database, Server, Login), keyed by label.
 * const database = await provider.getFields('Primary database')
 * const dbHost = database?.server
 *
 * // Explicit settings and a shorter cache, instead of the environment.
 * const staging = createOnePasswordProvider({
 *   host: 'http://localhost:8080',
 *   token: process.env.STAGING_OP_TOKEN,
 *   vault: 'Staging',
 *   cacheTtl: 10_000,
 * })
 * const stagingKeys = await staging.list()
 * ```
 *
 * @remarks
 * - **Item → value mapping.** The secret's value is the item's field whose purpose is
 *   `PASSWORD` (Password and Login items, and the items `set()` creates), else its
 *   `credential` field (API Credential items), else its only filled field (e.g. a Secure
 *   Note). An item with several filled fields and none of those throws
 *   `OnePasswordLookupError`; read it with `getFields()`, which maps every field
 *   `label -> value` (the field ID when the label is empty or repeated).
 * - **Titles must be unique.** Two active items with the same title make that secret throw
 *   `OnePasswordLookupError` instead of returning either value. Titles match exactly
 *   (case-sensitive).
 * - **`OP_CONNECT_VAULT` is a vault ID or exact title**, resolved with `GET /v1/vaults`; the
 *   Connect token must have access to it (read for reads, read+write for `set`/`delete`).
 * - **`OP_CONNECT_HOST` is the Connect server URL without `/v1`** (a trailing `/v1` is
 *   accepted). For a server mounted under another path, set `OP_CONNECT_BASE_URL` to the full
 *   API base instead. Plain `http://` sends the token unencrypted — use it only for a Connect
 *   server on the same host or private network.
 * - **Reads fail closed.** A missing setting throws `configNotConfiguredError` (a clean 503);
 *   Connect failures throw `OnePasswordApiError` (status, code, body), `OnePasswordNetworkError`
 *   (refused redirects, timeouts after 10 s), `OnePasswordResponseError` or
 *   `OnePasswordLookupError`. There is no silent fallback to `process.env`; `syncToEnv()` logs
 *   a failure and leaves env untouched, and `isAvailable()` returns `false`.
 * - **The cache serves values up to `cacheTtl` old.** A change made in the 1Password app shows
 *   up after the TTL; pass `cacheTtl: 0` to always ask Connect. A 401, 403 or 404 clears it.
 * - **`delete()` removes the whole item** titled with the key. `set()` creates a Password item
 *   when none exists, otherwise replaces the value field in place.
 * - Error messages and telemetry never contain secret values or the token.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
