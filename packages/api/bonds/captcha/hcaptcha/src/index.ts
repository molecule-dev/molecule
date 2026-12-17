/**
 * hCaptcha CAPTCHA provider for molecule.dev.
 *
 * @see https://docs.hcaptcha.com/
 *
 * @example
 * ```typescript
 * import { getProvider, setProvider, verifyCaptcha } from '@molecule/api-captcha'
 * import { provider } from '@molecule/api-captcha-hcaptcha'
 *
 * // Bond hCaptcha once at startup (reads HCAPTCHA_SECRET_KEY on each verify).
 * setProvider(provider)
 *
 * // The public site key for the browser widget (HCAPTCHA_SITE_KEY).
 * const siteKey = getProvider()?.getSiteKey?.()
 *
 * // In the protected route: verify the widget's token before doing the work.
 * const result = await verifyCaptcha({
 *   token: 'h-captcha-response-from-the-request-body',
 *   remoteIp: '203.0.113.7',
 *   expectedHostname: 'app.example.com',
 * })
 * if (!result.success) {
 *   throw Object.assign(new Error('CAPTCHA verification failed. Please try again.'), {
 *     statusCode: 400,
 *   })
 * }
 * ```
 * @remarks
 * - **Zero dependencies — talks to hCaptcha's siteverify API with the
 *   runtime's global `fetch`** (`POST https://api.hcaptcha.com/siteverify`,
 *   10 s timeout). The body is `application/x-www-form-urlencoded` — hCaptcha
 *   does not read JSON — and carries the secret, never the URL.
 * - **Configuration is lazy and env-driven**: `HCAPTCHA_SECRET_KEY` (and the
 *   optional `HCAPTCHA_SITE_KEY` / `HCAPTCHA_BASE_URL`) are read on EACH
 *   verification — never at import time. If the secret is absent, `verify()`
 *   throws a tagged config-missing error (clean 503 / `config.notConfigured`)
 *   naming `HCAPTCHA_SECRET_KEY`.
 * - **Set `HCAPTCHA_SITE_KEY`.** It is public: `getSiteKey()` hands it to the
 *   browser widget, and it is sent as `sitekey` with every verification so a
 *   token issued for a different site key is rejected.
 * - **The token arrives in the `h-captcha-response` form field** (or whatever
 *   your client sends it as). It expires about two minutes after the
 *   challenge and can be verified ONCE. Have the client reset the widget for
 *   a fresh token after every failed submit.
 * - **A rejected token resolves `{ success: false, errorCodes }`** with
 *   hCaptcha's codes (`invalid-input-response`, `expired-input-response`,
 *   `already-seen-response`, `missing-input-response`, …). An empty token
 *   resolves `missing-input-response` without a network call.
 * - **`expectedHostname` is checked here** after hCaptcha accepts the token:
 *   a mismatch resolves `{ success: false }` with `hostname-mismatch`
 *   (compared case-insensitively). **`expectedAction` and `idempotencyKey`
 *   are ignored** — hCaptcha has no action or idempotency concept; use a
 *   separate site key per form to keep tokens from crossing forms.
 * - **`remoteIp` is forwarded only when it is a valid IPv4 / IPv6 address.**
 *   hCaptcha fails a valid token with `invalid-remoteip` otherwise, so a
 *   malformed value (`unknown`, `ip:port`) is left out instead.
 * - **`score` is normalized to the core's direction** (`0` bot … `1` human):
 *   hCaptcha Enterprise reports a RISK score (`0` no risk … `1` threat), so
 *   `result.score` is `1 - risk`. Free and Pro plans report no score.
 * - **No verdict throws `HCaptchaApiError`** — a non-2xx response, a network
 *   failure, a timeout, an unreadable body, or a rejected secret key
 *   (hCaptcha answers `invalid-input-secret` / `missing-input-secret` /
 *   `sitekey-secret-mismatch` with HTTP 200) — carrying `status` and `code`,
 *   after reporting it through `trackBondFailure`. It is deliberately NOT
 *   tagged with `statusCode` / `errorKey`, so the API middleware returns its
 *   generic 500. Treat it as "not verified"; never as a pass.
 * - **hCaptcha's dummy test keys never check a real challenge** (secret
 *   `0x0000000000000000000000000000000000000000` accepts the dummy token and
 *   reports hostname `dummy-key-pass`). Use them only in automated tests,
 *   leave `expectedHostname` unset there, and never deploy them: a production
 *   secret must be the real one from the hCaptcha dashboard.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './secrets.js'
export * from './siteverify.js'
export * from './types.js'
