/**
 * Google reCAPTCHA (v2 and v3) CAPTCHA provider for molecule.dev.
 *
 * @see https://developers.google.com/recaptcha/docs/verify
 *
 * @example
 * ```typescript
 * import { getProvider, setProvider, verifyCaptcha } from '@molecule/api-captcha'
 * import { provider } from '@molecule/api-captcha-recaptcha'
 *
 * // Bond reCAPTCHA once at startup (reads RECAPTCHA_SECRET_KEY on each verify).
 * setProvider(provider)
 *
 * // The public site key for the browser (RECAPTCHA_SITE_KEY).
 * const siteKey = getProvider()?.getSiteKey?.()
 *
 * // In the protected route: verify the token before doing the work. For a v3
 * // key, pass the action the client gave grecaptcha.execute().
 * const result = await verifyCaptcha({
 *   token: 'g-recaptcha-response-from-the-request-body',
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
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-captcha'
 * import { createProvider } from '@molecule/api-captcha-recaptcha'
 *
 * // A stricter v3 threshold fixed in code (overrides RECAPTCHA_MIN_SCORE).
 * setProvider(createProvider({ minScore: 0.7 }))
 * ```
 * @remarks
 * - **Zero dependencies — talks to reCAPTCHA's siteverify API with the
 *   runtime's global `fetch`** (`POST
 *   https://www.google.com/recaptcha/api/siteverify`, form-encoded, 10 s
 *   timeout, redirects refused). The secret travels in the request body,
 *   never the URL.
 * - **One bond for v2 and v3.** v2 (checkbox, invisible) and v3 keys verify
 *   through the same endpoint; the key type decides what Google reports. v3
 *   tokens carry a `score` and an `action`; v2 tokens carry neither.
 * - **Configuration is lazy and env-driven**: `RECAPTCHA_SECRET_KEY` (and the
 *   optional `RECAPTCHA_MIN_SCORE` / `RECAPTCHA_BASE_URL`) are read on EACH
 *   verification — never at import time. If the secret is absent, `verify()`
 *   throws a tagged config-missing error (clean 503 / `config.notConfigured`)
 *   naming `RECAPTCHA_SECRET_KEY`. `RECAPTCHA_SITE_KEY` is public and only
 *   feeds `getSiteKey()`.
 * - **v3 scores below the threshold fail.** `score` runs from `0` (likely a
 *   bot) to `1` (likely human), the core's own direction. A v3 token scoring
 *   below the threshold resolves `{ success: false }` with
 *   `score-below-threshold` (and the score, for logs). The threshold is
 *   `createProvider({ minScore })`, else `RECAPTCHA_MIN_SCORE`, else `0.5`; a
 *   `RECAPTCHA_MIN_SCORE` that is not a number from 0 to 1 throws a tagged
 *   config error instead of guessing. v2 tokens have no score and are judged
 *   pass/fail.
 * - **Always pass `expectedAction` with a v3 key** (the same name the client
 *   gave `grecaptcha.execute(siteKey, { action })`), so a token earned on a
 *   low-value page cannot be spent on sign-up or login. A mismatch resolves
 *   `{ success: false }` with `action-mismatch`. v2 tokens report no action,
 *   so leave `expectedAction` unset for a v2 key (or pass `''`).
 * - **`expectedHostname` is checked here** (case-insensitively) after
 *   reCAPTCHA accepts the token: a mismatch resolves `{ success: false }` with
 *   `hostname-mismatch`. Pass it whenever "Verify the origin of reCAPTCHA
 *   solutions" is turned off for the key in the admin console. Android keys
 *   report `apk_package_name` instead of a hostname, so `expectedHostname`
 *   always fails for them; read `apkPackageName` from `siteverify()` there.
 * - **The token arrives in the `g-recaptcha-response` form field** (v2) or
 *   wherever your client sends the `grecaptcha.execute()` result (v3). It is
 *   valid for two minutes and can be verified ONCE: a second verification
 *   resolves `{ success: false }` with `timeout-or-duplicate`. Have the
 *   client get a fresh token after every failed submit. `idempotencyKey` is
 *   ignored — reCAPTCHA has no equivalent.
 * - **A rejected token resolves `{ success: false, errorCodes }`** with
 *   reCAPTCHA's codes (`invalid-input-response`, `timeout-or-duplicate`,
 *   `missing-input-response`, `bad-request`). An empty token resolves
 *   `missing-input-response` without a network call.
 * - **`remoteIp` is forwarded only when it is a valid IPv4 / IPv6 address**;
 *   anything else (`unknown`, `ip:port`) is left out.
 * - **No verdict throws `RecaptchaApiError`** — a non-2xx response, a network
 *   failure, a timeout, an unreadable body, a score outside 0 to 1, or a
 *   rejected secret key (Google answers `invalid-input-secret` /
 *   `missing-input-secret` with HTTP 200) — carrying `status` and `code`,
 *   after reporting it through `trackBondFailure`. It is deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500. Treat it as "not verified"; never as a pass.
 * - **Google's published v2 test keys always pass** without checking a real
 *   challenge (see the reCAPTCHA FAQ). Use them only in automated tests, leave
 *   `expectedHostname` / `expectedAction` unset there, and never deploy them.
 *   v3 has no test keys; create a separate key for test environments.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './siteverify.js'
export * from './types.js'
