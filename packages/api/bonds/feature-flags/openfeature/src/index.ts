/**
 * OpenFeature (OFREP) feature flags provider for molecule.dev.
 *
 * Evaluates flags on any backend that speaks the OpenFeature Remote Evaluation
 * Protocol (flagd, GO Feature Flag, Flipt, or a vendor's OFREP endpoint) over
 * the runtime's global `fetch`, with zero external dependencies.
 *
 * This provider EVALUATES flags only. `isEnabled()` and `evaluateForUser()`
 * work; `getFlag()`, `setFlag()`, `getAllFlags()` and `deleteFlag()` reject
 * with `OpenFeatureUnsupportedOperationError`, because OFREP has no endpoint
 * for flag definitions. Create, edit and delete flags in the flag backend.
 *
 * `OPENFEATURE_BASE_URL` is required: the root URL of your flag backend, the
 * part before `/ofrep/v1`. OFREP is a protocol, not a hosted service, so there
 * is no default host.
 *
 * @example
 * ```typescript
 * import { evaluateForUser, isEnabled, setProvider } from '@molecule/api-feature-flags'
 * import { createClient, createProvider, provider } from '@molecule/api-feature-flags-openfeature'
 *
 * // Wire the provider at startup. OPENFEATURE_BASE_URL (and the optional
 * // OPENFEATURE_API_KEY) are read from the environment on each call.
 * setProvider(provider)
 *
 * // One flag for one user: POST {base}/ofrep/v1/evaluate/flags/new-dashboard
 * const enabled = await isEnabled('new-dashboard', {
 *   userId: 'user-123',
 *   attributes: { plan: 'pro' },
 * })
 *
 * // Every flag for one user: POST {base}/ofrep/v1/evaluate/flags
 * const flags = await evaluateForUser('user-123')
 * console.log(enabled, flags)
 *
 * // Or configure in code, for a backend that takes its key as X-API-Key.
 * const custom = createProvider({
 *   baseUrl: 'https://flags.example.com',
 *   apiKey: 'my-key',
 *   authScheme: 'api-key',
 * })
 * setProvider(custom)
 *
 * // A flag that is not boolean: read its raw value and variant.
 * const client = createClient({ baseUrl: 'https://flags.example.com', apiKey: 'my-key' })
 * const theme = await client.evaluateFlag('theme-color', { targetingKey: 'user-123' })
 * console.log(theme.value, theme.variant)
 * ```
 *
 * @remarks
 * - **Zero dependencies.** Both endpoints are plain `POST`s with
 *   `{ "context": { "targetingKey": "<userId>", ...attributes } }`:
 *   `/ofrep/v1/evaluate/flags/{key}` for `isEnabled()` and
 *   `/ofrep/v1/evaluate/flags` for `evaluateForUser()`. `context.userId` is sent
 *   as `targetingKey` (it wins over an attribute of that name).
 * - **Configuration is lazy and env-driven.** `OPENFEATURE_BASE_URL`,
 *   `OPENFEATURE_API_KEY` and `OPENFEATURE_AUTH_SCHEME` are read on EACH call,
 *   never at import time, so a value a secrets bond resolves after import is
 *   honored. `OFREP_BASE_URL` and `OFREP_API_KEY` are read as fallbacks. With no
 *   base URL the call throws the tagged config-missing error (a clean 503 /
 *   `config.notConfigured` naming `OPENFEATURE_BASE_URL`). A base URL that ends
 *   in `/ofrep` or `/ofrep/v1` is accepted and trimmed.
 * - **Auth is optional.** With `OPENFEATURE_API_KEY` set, the key is sent as
 *   `Authorization: Bearer <key>`; set `OPENFEATURE_AUTH_SCHEME=api-key` to send
 *   `X-API-Key: <key>` instead. A backend that needs another header (a
 *   namespace or environment id) takes it through `createProvider({ headers })`.
 * - **Only the boolean `true` is on.** A flag the backend does not know, a
 *   failed evaluation, a flag that defers to the code default and a flag whose
 *   value is a string, number or object all read as `false`. For those values
 *   call `createClient().evaluateFlag()`, which returns the raw evaluation.
 * - **An unknown flag is `false`, a wrong URL is an error.** Only OFREP's own
 *   `404` with `errorCode: "FLAG_NOT_FOUND"` means "no such flag". Any other
 *   404, a redirect, or a 2xx body that is not OFREP JSON throws
 *   `OpenFeatureApiError`, so a mistyped base URL never reads as "every flag
 *   is off". Redirects are never followed: use the final URL.
 * - **`evaluateForUser(userId, flags)` answers every requested name**: a name
 *   the backend did not return is `false`. With no `flags` (or an empty list)
 *   it returns every flag the backend evaluated.
 * - **Rate limits are respected.** After a `429` with `Retry-After` (seconds or
 *   a date) no request is sent to that backend until the time has passed, at
 *   most 5 minutes; calls in between reject at once with an
 *   `OpenFeatureApiError` carrying `status: 429` and `retryAfterMs`.
 * - **Bulk results are revalidated, not trusted.** The `ETag` of a bulk
 *   evaluation is sent back as `If-None-Match`, and a `304` reuses the stored
 *   result, so a toggle still shows on the next call. The last 1000 contexts
 *   are kept in memory per provider (`cacheSize`); `isEnabled()` is never
 *   cached. Requests time out after 10 seconds (`timeoutMs`).
 * - **Errors surface as `OpenFeatureApiError`** carrying `status` (HTTP),
 *   `code` (the OpenFeature error code, such as `INVALID_CONTEXT` or
 *   `TARGETING_KEY_MISSING`) and `body`. They are deliberately NOT tagged with
 *   `statusCode` / `errorKey`, so the API middleware returns its generic 500
 *   instead of echoing the backend's status. Decide per call site whether a
 *   failed evaluation should fail the request or fall back to "off".
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './transport.js'
export * from './types.js'
