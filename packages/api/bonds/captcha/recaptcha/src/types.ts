/**
 * Configuration and wire types for Google reCAPTCHA's siteverify endpoint.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 */
export interface RecaptchaConfig {
  /**
   * The lowest reCAPTCHA v3 score that passes, from `0` to `1`. A v3 token
   * scoring below it resolves `{ success: false }` with
   * `score-below-threshold`. Takes precedence over `RECAPTCHA_MIN_SCORE`;
   * when both are unset the threshold is `0.5`. v2 tokens carry no score and
   * are not affected.
   */
  minScore?: number
}

/**
 * The caller-supplied form fields of `POST /siteverify`. The `secret` field is
 * added from `RECAPTCHA_SECRET_KEY` by the client and never passed around.
 */
export interface RecaptchaSiteverifyRequest {
  /** The response token the widget (v2) or `grecaptcha.execute()` (v3) produced. */
  response: string
  /** The end user's IP address. */
  remoteip?: string
}

/**
 * A siteverify verdict, narrowed from the JSON body reCAPTCHA returns.
 */
export interface RecaptchaSiteverifyResponse {
  /** Whether reCAPTCHA accepted the token. */
  success: boolean
  /** reCAPTCHA's failure codes (`error-codes` on the wire); empty on success. */
  errorCodes: string[]
  /**
   * The v3 score, from `0` (likely a bot) to `1` (likely human). Absent for
   * v2 tokens.
   */
  score?: number
  /** The v3 action the token was issued for, when it had one. */
  action?: string
  /** When the challenge was solved (ISO 8601), on success. */
  challengeTs?: string
  /** The hostname the token was solved on (web keys). */
  hostname?: string
  /** The Android package name the token was solved in (Android keys). */
  apkPackageName?: string
}
