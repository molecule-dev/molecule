/**
 * Plaid-specific types: environments and webhook verification.
 *
 * @module
 */

/** A Plaid API environment, chosen with `PLAID_ENV`. */
export type PlaidEnvironment = 'sandbox' | 'production'

/**
 * A webhook verification key as `POST /webhook_verification_key/get` returns
 * it: an EC P-256 public JWK plus Plaid's lifecycle fields.
 */
export interface PlaidWebhookVerificationKey {
  /** The signing algorithm; always `ES256`. */
  alg: string
  /** The curve; always `P-256`. */
  crv: string
  /** The key id the webhook JWT's `kid` header names. */
  kid: string
  /** The key type; always `EC`. */
  kty: string
  /** The key use; always `sig`. */
  use: string
  /** The curve point's base64url x coordinate. */
  x: string
  /** The curve point's base64url y coordinate. */
  y: string
  /** When Plaid created the key (Unix seconds). */
  created_at: number
  /** When Plaid retired the key (Unix seconds); `null` while it is current. */
  expired_at: number | null
}

/**
 * Looks up the verification key for a `kid`. The default fetches it from
 * Plaid (`POST /webhook_verification_key/get`) and caches it.
 */
export type PlaidWebhookKeyFetcher = (keyId: string) => Promise<PlaidWebhookVerificationKey>

/**
 * Why a webhook failed verification (`PlaidWebhookVerificationError.reason`).
 *
 * - `missing-header` — no `Plaid-Verification` header value.
 * - `malformed-jwt` — the header is not a compact JWT this bond accepts.
 * - `unsupported-alg` — the JWT's `alg` is anything but `ES256`.
 * - `invalid-key` — the key for the JWT's `kid` is not an EC P-256 signing key.
 * - `expired-key` — Plaid has retired the key the JWT names.
 * - `bad-signature` — the signature does not verify against the key.
 * - `stale` — `iat` is missing, older than 5 minutes, or in the future.
 * - `body-mismatch` — `request_body_sha256` does not match the raw body.
 * - `invalid-body` — the raw body is not a string/Buffer or not a Plaid webhook object.
 */
export type PlaidWebhookVerificationFailure =
  | 'missing-header'
  | 'malformed-jwt'
  | 'unsupported-alg'
  | 'invalid-key'
  | 'expired-key'
  | 'bad-signature'
  | 'stale'
  | 'body-mismatch'
  | 'invalid-body'

/**
 * A verified Plaid webhook body. Branch on `webhook_type` + `webhook_code`
 * (e.g. `TRANSACTIONS` + `SYNC_UPDATES_AVAILABLE`, `ITEM` + `ERROR`); the
 * remaining fields depend on the webhook.
 */
export interface PlaidWebhookBody {
  /** The webhook's family (`TRANSACTIONS`, `ITEM`, …). */
  webhook_type: string
  /** The event within the family (`SYNC_UPDATES_AVAILABLE`, `ERROR`, …). */
  webhook_code: string
  /** The item (connection) the webhook is about, when it is about one. */
  item_id?: string
  /** The Plaid environment that sent it (`sandbox` / `production`). */
  environment?: string
  /** Every other field the webhook carries. */
  [field: string]: unknown
}
