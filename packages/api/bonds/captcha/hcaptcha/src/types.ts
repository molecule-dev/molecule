/**
 * Wire types for hCaptcha's siteverify endpoint.
 *
 * @module
 */

/**
 * The caller-supplied form fields of `POST /siteverify`. The `secret` and
 * `sitekey` fields are added from `HCAPTCHA_SECRET_KEY` / `HCAPTCHA_SITE_KEY`
 * by the client and never passed around.
 */
export interface HCaptchaSiteverifyRequest {
  /** The response token the widget produced in the browser. */
  response: string
  /** The end user's IP address. Sent only when it is a valid IPv4 / IPv6 address. */
  remoteip?: string
}

/**
 * A siteverify verdict, narrowed from the JSON body hCaptcha returns.
 */
export interface HCaptchaSiteverifyResponse {
  /** Whether hCaptcha accepted the token. */
  success: boolean
  /** hCaptcha's failure codes (`error-codes` on the wire); empty on success. */
  errorCodes: string[]
  /** When the challenge was solved (ISO 8601), on success. */
  challengeTs?: string
  /** The hostname the widget was solved on, on success. */
  hostname?: string
  /**
   * hCaptcha's RISK score (`score` on the wire, Enterprise only): `0` is no
   * risk, `1` is a confirmed threat — the opposite direction of the core's
   * `score`.
   */
  riskScore?: number
  /** The reasons behind the risk score (`score_reason` on the wire, Enterprise only). */
  scoreReasons?: string[]
}
