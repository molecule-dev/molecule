/**
 * Type definitions for the CAPTCHA verification core interface.
 *
 * @module
 */

/**
 * Parameters for verifying a CAPTCHA response token on the server.
 */
export interface CaptchaVerifyParams {
  /**
   * The response token the CAPTCHA widget produced in the browser and the
   * client sent with the request it protects (a form field, JSON property or
   * header). An empty token is never a pass: providers resolve
   * `{ success: false }` for it.
   */
  token: string
  /**
   * The end user's IP address, forwarded to the provider as an extra signal.
   * Optional everywhere; pass the real client IP (not a proxy's) or omit it.
   */
  remoteIp?: string
  /**
   * The action name the widget was rendered with (e.g. `'login'`). When set,
   * a token issued for a different action — or for none — resolves
   * `{ success: false }`, so a token solved on a low-value form cannot be
   * spent on a high-value one. Providers with no action concept (hCaptcha)
   * ignore it; use one site key per form there instead.
   */
  expectedAction?: string
  /**
   * The hostname the widget must have been solved on (e.g. `'app.example.com'`,
   * no scheme or port). When set, a token solved on any other hostname
   * resolves `{ success: false }`. Compared case-insensitively.
   */
  expectedHostname?: string
  /**
   * A caller-generated unique key (a UUID) that lets the SAME token be
   * verified again by a retry of the same request without counting as a
   * replay. Honored by providers that support it (Turnstile); ignored by the
   * rest, where a token can be verified exactly once.
   */
  idempotencyKey?: string
}

/**
 * Result of verifying a CAPTCHA response token.
 */
export interface CaptchaVerifyResult {
  /**
   * Whether the token is valid AND every `expected*` check passed. This is
   * the only field that decides the outcome: reject the request unless it is
   * `true`.
   */
  success: boolean
  /**
   * How likely the visitor is human, from `0` (almost certainly a bot) to `1`
   * (almost certainly human) — the same direction for every provider, so a
   * threshold such as `score < 0.5` means the same thing after swapping
   * bonds. Present only when the provider scores the visit (hCaptcha
   * Enterprise); absent for pass/fail providers (Turnstile). Never treat an
   * absent score as `0`.
   */
  score?: number
  /**
   * The action name the token was issued for, when the provider reports one.
   */
  action?: string
  /**
   * The hostname the widget was solved on, when the provider reports it.
   */
  hostname?: string
  /**
   * When the challenge was solved, as the ISO 8601 timestamp the provider
   * reported.
   */
  challengeTs?: string
  /**
   * Machine-readable reasons the verification failed (the provider's own
   * codes, e.g. `'invalid-input-response'`, `'timeout-or-duplicate'`, plus a
   * bond's `'action-mismatch'` / `'hostname-mismatch'`). For logs and
   * diagnostics — show the user a plain "please try again" instead.
   */
  errorCodes?: string[]
}

/**
 * CAPTCHA provider interface. Each bond (Turnstile, hCaptcha, …) implements
 * this against its vendor's server-side verification endpoint.
 */
export interface CaptchaProvider {
  /**
   * The provider's identifier (e.g. `'turnstile'`, `'hcaptcha'`).
   */
  name: string

  /**
   * Verifies a response token with the provider.
   *
   * A token the provider rejects (wrong, expired, already used, or failing an
   * `expected*` check) RESOLVES `{ success: false, errorCodes }` — it never
   * throws. The promise REJECTS only when no verdict could be obtained: the
   * provider's secret is not configured, or the provider could not be reached
   * or answered with an error. Callers must treat a rejection as "not
   * verified", never as a pass.
   */
  verify(params: CaptchaVerifyParams): Promise<CaptchaVerifyResult>

  /**
   * Returns the PUBLIC site key the browser widget is rendered with, when the
   * provider has one configured. Safe to send to the client (unlike the
   * secret key, which never leaves the server).
   */
  getSiteKey?(): string | undefined
}
