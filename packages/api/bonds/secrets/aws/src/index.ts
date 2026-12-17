/**
 * AWS Secrets Manager secrets provider for molecule.dev.
 *
 * Reads and writes secrets in AWS Secrets Manager over its JSON API with global
 * `fetch` and AWS Signature Version 4 built on `node:crypto` — no AWS SDK. Each
 * key is its own secret (named `AWS_SECRETS_PREFIX` + key), or every key lives in
 * one JSON "bundle" secret (`AWS_SECRETS_BUNDLE_ID`). Reads are cached for a TTL
 * (default 60 s; writes clear it).
 *
 * @example
 * ```typescript
 * import { get, setProvider } from '@molecule/api-secrets'
 * import { createAwsSecretsProvider, provider } from '@molecule/api-secrets-aws'
 *
 * // Reads AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_REGION (default us-east-1)
 * // and AWS_SECRETS_PREFIX from process.env on every call.
 * setProvider(provider)
 *
 * // Confirm Secrets Manager is really serving secrets, rather than the env fallback.
 * if (!(await provider.isAvailable())) {
 *   console.error('AWS Secrets Manager is unreachable or misconfigured')
 * }
 * const stripeKey = await get('STRIPE_SECRET_KEY')
 *
 * // Every key inside one key/value secret, in another region.
 * const bundle = createAwsSecretsProvider({ bundleSecretId: 'myapp/prod', region: 'eu-west-1' })
 * const databaseUrl = await bundle.get('DATABASE_URL')
 * ```
 *
 * @remarks
 * - **Configuration is read on every call, never at import time**, so credentials
 *   loaded into `process.env` after import (a `.env` loader) are honored. A missing
 *   `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY` raises `configNotConfiguredError`
 *   (a 503 naming the key) — which `get`/`getMany` treat like any read failure under
 *   `fallbackToEnv`, while `set`/`delete` throw it. Only static keys are used (options
 *   or env, plus `AWS_SESSION_TOKEN` for temporary credentials): there is no
 *   instance-profile, IRSA or SSO credential chain.
 * - **Region:** `AWS_REGION`, default `us-east-1`. `AWS_DEFAULT_REGION` is NOT read
 *   (like AWS SDK v3). A wrong region does not error: AWS answers "not found", so
 *   every `get` returns `undefined`. The endpoint is
 *   `https://secretsmanager.<region>.amazonaws.com` (`.amazonaws.com.cn` for `cn-`);
 *   `AWS_SECRETS_BASE_URL` overrides it (LocalStack, VPC or FIPS endpoints) and
 *   requests are still signed for `AWS_REGION`.
 * - **Per-key mode** (default): `get('STRIPE_SECRET_KEY')` reads the secret
 *   `<AWS_SECRETS_PREFIX>STRIPE_SECRET_KEY` (the prefix is a NAME prefix such as
 *   `myapp/prod/`, not an ARN). Only `SecretString` is served; a `SecretBinary`
 *   secret is an error. `getMany` uses `BatchGetSecretValue` (20 per call) and
 *   switches to one `GetSecretValue` per key when the IAM policy denies the batch.
 * - **Bundle mode** (`AWS_SECRETS_BUNDLE_ID` / `bundleSecretId`): one secret holds
 *   a JSON object (the console's key/value type); numbers and booleans are
 *   stringified, nested values are an error, and the prefix is ignored. `set` and
 *   `delete` rewrite the whole secret from a fresh read: writes in one provider
 *   are serialized, but a writer in ANOTHER process can overwrite a concurrent
 *   update.
 * - **IAM permissions:** `secretsmanager:GetSecretValue` (plus
 *   `BatchGetSecretValue` for batched reads), `ListSecrets` for `isAvailable()` in
 *   per-key mode, `PutSecretValue` + `CreateSecret` for `set`, `DeleteSecret` for
 *   `delete`, and `kms:Decrypt` when the secrets use a customer-managed KMS key.
 * - A missing secret reads as `undefined` and is cached for the TTL like any
 *   value; so is a secret scheduled for deletion. `isAvailable()` probes with
 *   `ListSecrets` (per-key) or reads the bundle, which must exist.
 * - **Denials:** rejected credentials (`UnrecognizedClientException`,
 *   `InvalidSignatureException`, `ExpiredTokenException`, …) clear the cache and
 *   disable the env fallback until AWS accepts a request again; an
 *   `AccessDeniedException` fails that read without the env fallback. Other read
 *   failures are logged at `error` and, with `fallbackToEnv` (default `true`;
 *   disable via the option or `AWS_SECRETS_FALLBACK_TO_ENV=false`), return the
 *   possibly STALE `process.env` value.
 * - **`set()`** stores a new version (`PutSecretValue`) or creates the secret.
 *   **`delete()`** schedules deletion with AWS's 30-day recovery window: the
 *   name cannot be reused (and `set` throws `InvalidRequestException`) until it
 *   is restored in the console or the window ends. Pass
 *   `forceDeleteWithoutRecovery: true` for immediate, irreversible deletion, or
 *   `recoveryWindowInDays` (7–30). Deleting a missing key is a no-op.
 * - AWS HTTP errors throw `AwsSecretsApiError` (`status`, `code`, `body`),
 *   deliberately without `statusCode`/`errorKey`, so the API answers 500 rather
 *   than echoing AWS's status. No error, log line or telemetry event carries a
 *   secret value.
 *
 * @module
 */

export * from './browser-guard.js'
export * from './constants.js'
export * from './errors.js'
export * from './provider.js'
export * from './secrets.js'
export * from './types.js'
