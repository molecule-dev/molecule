/**
 * CAPTCHA verification core interface for molecule.dev.
 *
 * Defines the standard interface for server-side CAPTCHA / bot-protection
 * providers (Cloudflare Turnstile, hCaptcha, …). The browser widget produces
 * a one-time response token; the client sends it with the request it
 * protects (sign-up, login, contact form) and YOUR API verifies it with
 * `verifyCaptcha()` before doing the work. Bond a concrete provider such as
 * `@molecule/api-captcha-turnstile` or `@molecule/api-captcha-hcaptcha` with
 * `setProvider()`.
 *
 * @example
 * ```typescript
 * import { getProvider, setProvider, verifyCaptcha } from '@molecule/api-captcha'
 * import { provider } from '@molecule/api-captcha-turnstile'
 *
 * // Bond a provider once at startup.
 * setProvider(provider)
 *
 * // The public site key the browser widget needs (safe to send to the client).
 * const siteKey = getProvider()?.getSiteKey?.()
 *
 * // In the route the widget protects: verify the token the client sent BEFORE
 * // doing the work, and reject unless `success` is true.
 * const result = await verifyCaptcha({
 *   token: 'token-from-the-request-body',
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
 * - **Verification is SERVER-SIDE only.** The widget succeeding in the
 *   browser proves nothing — a bot can skip the widget and call your API
 *   directly. Every protected route must call `verifyCaptcha()` itself and
 *   reject unless `result.success === true`. The provider's SECRET key stays
 *   on the server; only the site key (`getSiteKey()`) goes to the client.
 * - **A rejected token resolves, an outage throws.** A wrong, expired, reused
 *   or mismatched token RESOLVES `{ success: false, errorCodes }` — answer
 *   with a 4xx and let the user retry. `verifyCaptcha()` THROWS only when no
 *   verdict exists: no provider bonded, the provider's secret missing, or the
 *   provider unreachable. Never turn a thrown error into a pass with a
 *   blanket `catch` — that disables the protection exactly when it is under
 *   attack.
 * - **Tokens are single-use and short-lived** (minutes). Verify each token
 *   once, on the request it arrived with, and have the client reset the
 *   widget for a fresh token after any failed submit. A second verification
 *   of the same token fails as a replay unless the provider supports
 *   `idempotencyKey` (Turnstile) and the retry passes the same key.
 * - **`expectedAction` / `expectedHostname` are checked by the bond**, and a
 *   mismatch resolves `{ success: false }` with an `'action-mismatch'` /
 *   `'hostname-mismatch'` error code. Providers with no action concept
 *   (hCaptcha) ignore `expectedAction`.
 * - **`score` always means "how likely human"** — `0` is a bot, `1` is a
 *   human — whichever provider is bonded, and it is absent for pass/fail
 *   providers. Decide on `success` first; use `score` only as an extra
 *   threshold when it is present.
 * - `errorCodes` are for logs. Show the user a plain "please try again".
 *
 * @module
 */

export * from './browser-guard.js'
export * from './provider.js'
export * from './types.js'
