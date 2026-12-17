/**
 * Infisical secrets provider for molecule.dev.
 *
 * Reads secrets from one Infisical project environment (and folder) over the
 * Infisical REST API with global `fetch` — no SDK — caching the whole set for a
 * TTL (default 60 s; writes clear it). Authenticates with a machine identity's
 * Universal Auth client ID + secret (the access token is cached and renewed
 * automatically) or a direct bearer token.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-secrets'
 * import { createInfisicalProvider, provider } from '@molecule/api-secrets-infisical'
 *
 * // Reads INFISICAL_PROJECT_ID, INFISICAL_ENVIRONMENT and INFISICAL_CLIENT_ID +
 * // INFISICAL_CLIENT_SECRET (or INFISICAL_TOKEN) from process.env on every call.
 * setProvider(provider)
 *
 * // Confirm Infisical is really serving secrets, rather than the env fallback.
 * if (!(await provider.isAvailable())) {
 *   console.error('Infisical is unreachable or misconfigured')
 * }
 *
 * // A provider scoped to another environment and folder.
 * const billing = createInfisicalProvider({ environment: 'prod', secretPath: '/billing' })
 * const stripeKey = await billing.get('STRIPE_SECRET_KEY')
 * ```
 *
 * @remarks
 * - **Configuration is read on every call, never at import time**, so secrets
 *   loaded into `process.env` after import (a `.env` loader) are honored. A
 *   missing `INFISICAL_PROJECT_ID`, `INFISICAL_ENVIRONMENT` or credential raises
 *   `configNotConfiguredError` (a 503 naming the key) — which `get`/`getMany`
 *   treat like any read failure under `fallbackToEnv`, while `set`/`delete`
 *   throw it.
 * - **Auth order:** an explicit `token` option, then Universal Auth when both a
 *   client ID and secret resolve, then `INFISICAL_TOKEN`. The machine identity
 *   must be added to the project with read access to the environment and folder
 *   (write access for `set`/`delete`), or Infisical answers 403.
 * - **Region / self-hosted:** the default is Infisical Cloud US
 *   (`https://app.infisical.com/api`). EU projects MUST set
 *   `INFISICAL_BASE_URL=https://eu.infisical.com/api` — the US host does not
 *   know them. A bare origin gets `/api` appended.
 * - **A 401 or 403 clears the cache and disables the env fallback** until
 *   Infisical authorizes a request again. A Universal Auth token rejected with
 *   401 is renewed once and the request retried first. Other read failures are
 *   logged at `error` and, with `fallbackToEnv` (default `true`; disable via the
 *   option or `INFISICAL_FALLBACK_TO_ENV=false`), return the possibly STALE
 *   `process.env` value. Call `provider.isAvailable()` at boot to confirm
 *   Infisical is used.
 * - **`set()` updates, or creates when Infisical answers 404**, as a shared
 *   secret in the configured folder. Infisical expands `${OTHER_KEY}`
 *   references in values on read (`expandSecretReferences: false` to serve them
 *   verbatim).
 * - **`delete()` really deletes**; deleting a secret that does not exist throws
 *   `InfisicalApiError` with `status` 404.
 * - Imported secrets are served (`includeImports: false` to skip them): the
 *   environment's own secrets override imports, and the bottom-most import wins
 *   among imports. A value Infisical hides from the identity is never served.
 * - Infisical HTTP errors throw `InfisicalApiError` (`status`, `code`, `body`),
 *   deliberately without `statusCode`/`errorKey`, so the API answers 500 rather
 *   than echoing Infisical's status to the client.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
