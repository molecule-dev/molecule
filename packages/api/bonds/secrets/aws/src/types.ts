/**
 * Types for the AWS Secrets Manager secrets provider.
 *
 * @module
 */

/** The Secrets Manager JSON-RPC operations this provider calls (sent as `X-Amz-Target`). */
export type AwsSecretsTarget =
  | 'GetSecretValue'
  | 'BatchGetSecretValue'
  | 'PutSecretValue'
  | 'CreateSecret'
  | 'DeleteSecret'
  | 'ListSecrets'

/**
 * Options for `createAwsSecretsProvider()`. Every connection setting falls
 * back to its environment variable, read on each call (never at import time).
 */
export interface AwsSecretsProviderOptions {
  /** IAM access key ID. Defaults to `AWS_ACCESS_KEY_ID`. */
  accessKeyId?: string

  /** IAM secret access key. Defaults to `AWS_SECRET_ACCESS_KEY`. */
  secretAccessKey?: string

  /** Session token of temporary (STS) credentials. Defaults to `AWS_SESSION_TOKEN`. */
  sessionToken?: string

  /**
   * AWS region the secrets live in; requests are signed for it.
   * Defaults to `AWS_REGION`, else `us-east-1`.
   */
  region?: string

  /**
   * Endpoint override (LocalStack, a VPC interface endpoint, a FIPS endpoint).
   * Defaults to `AWS_SECRETS_BASE_URL`, else the regional endpoint.
   */
  baseUrl?: string

  /**
   * Prefix prepended to every key to form the secret name in per-key mode
   * (`myapp/prod/` + `STRIPE_SECRET_KEY` → `myapp/prod/STRIPE_SECRET_KEY`).
   * Defaults to `AWS_SECRETS_PREFIX`, else none. Ignored in bundle mode.
   */
  prefix?: string

  /**
   * Name or ARN of ONE secret holding every key as a JSON object (bundle mode).
   * Defaults to `AWS_SECRETS_BUNDLE_ID`; when neither is set, each key is its
   * own secret.
   */
  bundleSecretId?: string

  /**
   * How long read values (including "not found") are reused, in milliseconds.
   * `0` disables caching. Writes always clear the cache.
   * @default 60000 (1 minute)
   */
  cacheTtl?: number

  /**
   * When a read fails (missing credentials, network or service error), whether
   * `get`/`getMany` fall back to `process.env`.
   *
   * - `true` (**default**) — return the `process.env` value, logged at `error`
   *   severity because it may be STALE or WRONG relative to Secrets Manager.
   * - `false` — re-throw so callers get a hard failure instead of a
   *   possibly-wrong secret.
   *
   * Defaults from `AWS_SECRETS_FALLBACK_TO_ENV` (`false`/`0`/`no`/`off` to
   * disable) when unset here, else `true`. An access denial never falls back.
   */
  fallbackToEnv?: boolean

  /**
   * Delete secrets immediately and irreversibly instead of scheduling them for
   * deletion. Per-key mode only. Cannot be combined with `recoveryWindowInDays`.
   * @default false
   */
  forceDeleteWithoutRecovery?: boolean

  /**
   * Days (7–30) a deleted secret stays recoverable before AWS removes it; the
   * name cannot be reused until then. Per-key mode only.
   * @default 30 (the AWS default)
   */
  recoveryWindowInDays?: number
}

/** An AWS JSON-protocol error body, normalized. */
export interface AwsSecretsErrorBody {
  /**
   * The error type exactly as AWS sent it (`__type`, else the
   * `x-amzn-ErrorType` header), possibly namespaced
   * (`com.amazonaws.secretsmanager#ResourceNotFoundException`).
   */
  readonly __type?: string

  /** AWS's error message, capped and scrubbed of any value the request carried. */
  readonly message?: string
}
