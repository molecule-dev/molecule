/**
 * Cloudflare Turnstile CAPTCHA provider for molecule.dev.
 *
 * @see https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
 *
 * @example
 * ```typescript
 * import { getProvider, setProvider, verifyCaptcha } from '@molecule/api-captcha'
 * import { provider } from '@molecule/api-captcha-turnstile'
 *
 * // Bond Turnstile once at startup (reads TURNSTILE_SECRET_KEY on each verify).
 * setProvider(provider)
 *
 * // The public site key for the browser widget (TURNSTILE_SITE_KEY).
 * const siteKey = getProvider()?.getSiteKey?.()
 *
 * // In the protected route: verify the widget's token before doing the work.
 * const result = await verifyCaptcha({
 *   token: 'cf-turnstile-response-from-the-request-body',
 *   remoteIp: '203.0.113.7',
 *   expectedAction: 'signup',
 *   expectedHostname: 'app.example.com',
 * })
 * if (!result.success) {
 *   throw Object.assign(new Error('CAPTCHA verification failed. Please try again.'), {
 *     statusCode: 400,
 *   })
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to Turnstile's siteverify API with the
 *   runtime's global `fetch`** (`POST
 *   https://challenges.cloudflare.com/turnstile/v0/siteverify`, form-encoded,
 *   10 s timeout). The secret travels in the request body, never the URL.
 * - **Configuration is lazy and env-driven**: `TURNSTILE_SECRET_KEY` (and the
 *   optional `TURNSTILE_BASE_URL` override) are read on EACH verification —
 *   never at import time. If the secret is absent, `verify()` throws a tagged
 *   config-missing error (clean 503 / `config.notConfigured`) naming
 *   `TURNSTILE_SECRET_KEY`. `TURNSTILE_SITE_KEY` is public and only feeds
 *   `getSiteKey()`.
 * - **The token arrives in the `cf-turnstile-response` form field** (or
 *   whatever your client sends it as). It is valid for 300 seconds and can be
 *   verified ONCE: a second verification resolves `{ success: false }` with
 *   `timeout-or-duplicate`. Have the client reset the widget for a fresh
 *   token after every failed submit. A server-side retry of the same request
 *   may reuse the token only by passing the same `idempotencyKey` (a UUID).
 * - **A rejected token resolves `{ success: false, errorCodes }`** with
 *   Turnstile's codes (`invalid-input-response`, `timeout-or-duplicate`,
 *   `missing-input-response`, `bad-request`). An empty token resolves
 *   `missing-input-response` without a network call.
 * - **`expectedAction` / `expectedHostname` are checked here** after
 *   Turnstile accepts the token: a mismatch resolves `{ success: false }`
 *   with `action-mismatch` / `hostname-mismatch` (the hostname compares
 *   case-insensitively; a widget rendered without an action matches only
 *   `expectedAction: ''`).
 * - **No verdict throws `TurnstileApiError`** — a non-2xx response (Cloudflare
 *   answers a wrong secret key with HTTP 400 `invalid-input-secret`), a
 *   network failure, a timeout or an unreadable body — carrying `status` and
 *   `code`, after reporting it through `trackBondFailure`. It is deliberately
 *   NOT tagged with `statusCode` / `errorKey`, so the API middleware returns
 *   its generic 500. Treat it as "not verified"; never as a pass.
 * - **Cloudflare's dummy test keys never check a real challenge** (secret
 *   `1x0000000000000000000000000000000AA` always passes and reports hostname
 *   `example.com` with no action). Use them only in automated tests, leave
 *   `expectedHostname` / `expectedAction` unset there, and never deploy them:
 *   a production secret must be the real one from the Cloudflare dashboard.
 * - Turnstile reports no `score`; `result.score` is always absent.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './siteverify.js'
export * from './types.js'
