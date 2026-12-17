/**
 * AWS Secrets Manager HTTP client — resolves configuration from options and
 * the environment on every call, signs each JSON-RPC request with SigV4 and
 * sends it with a deadline and no redirects.
 *
 * Internal to this package: the barrel does not re-export it.
 *
 * @see https://docs.aws.amazon.com/secretsmanager/latest/apireference/Welcome.html
 *
 * @module
 */

import { createHash } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so
// `configNotConfiguredError` carries their description and setup URL even
// when this module is imported directly (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import { AWS_SECRETS_DEFAULT_REGION } from './constants.js'
import { AwsSecretsApiError } from './errors.js'
import { type AwsCredentials, signAwsRequest } from './sigv4.js'
import type { AwsSecretsErrorBody, AwsSecretsProviderOptions, AwsSecretsTarget } from './types.js'

/** Deadline for one HTTP exchange, covering the response headers AND body. */
const REQUEST_TIMEOUT_MS = 10_000

/** The SigV4 service name and `X-Amz-Target` namespace. */
const SERVICE = 'secretsmanager'

/** Content type of the AWS JSON 1.1 protocol. */
const CONTENT_TYPE = 'application/x-amz-json-1.1'

/** The longest AWS error message kept in an error. */
const MAX_REASON_LENGTH = 500

/** What `configNotConfiguredError` reports as disabled. */
const CAPABILITY = 'AWS Secrets Manager access'

/** An AWS region name such as `us-east-1`, `eu-central-2` or `us-gov-west-1`. */
const REGION_PATTERN = /^[a-z]{2}(?:-[a-z0-9]+)+$/

const INVALID_BASE_URL =
  'AWS_SECRETS_BASE_URL must be an absolute http(s) URL without credentials, query or fragment, such as http://localhost:4566.'

/** Configuration resolved for one provider operation. */
export interface ResolvedAwsSecretsConfig {
  /** Endpoint without a trailing slash. */
  readonly baseUrl: string
  /** Region requests are signed for. */
  readonly region: string
  /** Credentials requests are signed with. */
  readonly credentials: AwsCredentials
  /** Secret-name prefix for per-key mode (possibly empty). */
  readonly prefix: string
  /** The bundle secret's name or ARN; `undefined` in per-key mode. */
  readonly bundleSecretId: string | undefined
}

/**
 * Whether a value is a JSON object (not `null`, not an array).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Trims a configured value, treating an empty string as unset.
 * @param value - The raw option or environment value.
 * @returns The trimmed value, or `undefined` when blank.
 */
const clean = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Resolves one setting from its option, else its environment variable (read now).
 * @param option - The explicit option value.
 * @param envKey - The environment variable to fall back to.
 * @returns The resolved value, or `undefined` when neither is set.
 */
const setting = (option: string | undefined, envKey: string): string | undefined =>
  clean(option) ?? clean(process.env[envKey])

/**
 * Builds the default endpoint for a region.
 * @param region - A validated region name.
 * @returns The regional endpoint (`.amazonaws.com.cn` for the `cn-` regions).
 */
export function regionalBaseUrl(region: string): string {
  const domain = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'
  return `https://${SERVICE}.${region}.${domain}`
}

/**
 * Normalizes the endpoint: the override when one is set (trailing slashes
 * dropped), else the regional endpoint.
 * @param raw - The configured override, or `undefined`.
 * @param region - The validated region.
 * @returns The endpoint without a trailing slash.
 * @throws {TypeError} When the override is not an absolute http(s) URL free of credentials, query and fragment.
 */
export function resolveBaseUrl(raw: string | undefined, region: string): string {
  const value = clean(raw)
  if (!value) return regionalBaseUrl(region)
  // The value is never echoed back: a mistyped URL may hold credentials.
  if (!URL.canParse(value)) throw new TypeError(INVALID_BASE_URL)
  const url = new URL(value)
  if (
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new TypeError(INVALID_BASE_URL)
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
}

/**
 * Resolves the configuration for one operation from options and the current
 * environment. Called on every operation — nothing is captured at import time.
 * @param options - Provider options; unset fields fall back to `AWS_*` env vars.
 * @returns The resolved configuration.
 * @throws {Error} A `configNotConfiguredError` for a missing access key ID or secret access key.
 * @throws {TypeError} For an invalid region or endpoint override.
 */
export function resolveConfig(options: AwsSecretsProviderOptions): ResolvedAwsSecretsConfig {
  const accessKeyId = setting(options.accessKeyId, 'AWS_ACCESS_KEY_ID')
  if (!accessKeyId) throw configNotConfiguredError('AWS_ACCESS_KEY_ID', CAPABILITY)
  const secretAccessKey = setting(options.secretAccessKey, 'AWS_SECRET_ACCESS_KEY')
  if (!secretAccessKey) throw configNotConfiguredError('AWS_SECRET_ACCESS_KEY', CAPABILITY)
  const sessionToken = setting(options.sessionToken, 'AWS_SESSION_TOKEN')
  const region = setting(options.region, 'AWS_REGION') ?? AWS_SECRETS_DEFAULT_REGION
  if (!REGION_PATTERN.test(region)) {
    throw new TypeError(
      `AWS_REGION must be an AWS region name such as us-east-1 (got "${region}").`,
    )
  }
  return {
    baseUrl: resolveBaseUrl(setting(options.baseUrl, 'AWS_SECRETS_BASE_URL'), region),
    region,
    credentials: sessionToken
      ? { accessKeyId, secretAccessKey, sessionToken }
      : { accessKeyId, secretAccessKey },
    prefix: setting(options.prefix, 'AWS_SECRETS_PREFIX') ?? '',
    bundleSecretId: setting(options.bundleSecretId, 'AWS_SECRETS_BUNDLE_ID'),
  }
}

/**
 * Identifies the secrets a configuration reads — endpoint, region, credentials,
 * prefix and bundle — as a SHA-256 digest, so a cache filled under one
 * configuration is never served under another and no plain copy of a
 * credential is kept.
 * @param config - The resolved configuration.
 * @returns An opaque cache key.
 */
export function configScope(config: ResolvedAwsSecretsConfig): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.baseUrl,
        config.region,
        config.credentials.accessKeyId,
        config.credentials.secretAccessKey,
        config.credentials.sessionToken ?? '',
        config.prefix,
        config.bundleSecretId ?? '',
      ]),
    )
    .digest('hex')
}

/**
 * Builds the error for an exchange that failed before a usable reply. The
 * underlying error's MESSAGE is withheld — fetch quotes a malformed header
 * value, i.e. the Authorization credential, and loggers print a `cause` chain —
 * so the cause keeps only its credential-free parts: the error name and a
 * system error code such as `ECONNREFUSED`.
 * @param what - What failed, completing "AWS Secrets Manager …".
 * @param error - The thrown value.
 * @returns The error to throw.
 */
function exchangeFailure(what: string, error: unknown): Error {
  const name = error instanceof Error ? error.name : typeof error
  const rawCode = error instanceof Error && isRecord(error.cause) ? error.cause.code : undefined
  const code =
    typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(rawCode) ? rawCode : undefined
  const reason =
    name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : (code ?? 'network error')
  return new Error(`AWS Secrets Manager ${what} (${reason}).`, { cause: { name, code } })
}

/**
 * Parses a reply body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw reply text.
 * @returns The parsed value, or `undefined`.
 */
function parseJson(text: string): unknown {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: callers treat a non-JSON body (a proxy's HTML page) as
    // "no structured body", and the raw text is never surfaced.
    return undefined
  }
}

/**
 * Strips the namespace and any URI suffix from an AWS error type
 * (`com.amazonaws.secretsmanager#ResourceNotFoundException`,
 * `ResourceNotFoundException:http://internal.amazon.com/…`).
 * @param type - The raw error type.
 * @returns The bare error code, or `undefined`.
 */
export function sanitizeErrorCode(type: string | undefined): string | undefined {
  if (!type) return undefined
  const withoutUri = type.split(':')[0] ?? ''
  const code = withoutUri.slice(withoutUri.lastIndexOf('#') + 1).trim()
  return code || undefined
}

/**
 * Replaces every occurrence of the given values in a message, so an error can
 * never quote a secret value the request carried.
 * @param message - The message.
 * @param sensitive - Values to scrub.
 * @returns The scrubbed message.
 */
function redact(message: string, sensitive: readonly string[]): string {
  let result = message
  for (const value of [...sensitive].sort((a, b) => b.length - a.length)) {
    if (value) result = result.split(value).join('[redacted]')
  }
  return result
}

/**
 * Builds the typed error for a non-2xx reply.
 * @param response - The non-2xx response.
 * @param text - The reply body text.
 * @param sensitive - Request values to scrub from AWS's message.
 * @returns The error to throw.
 */
function apiError(
  response: Response,
  text: string,
  sensitive: readonly string[],
): AwsSecretsApiError {
  const parsed = parseJson(text)
  const record = isRecord(parsed) ? parsed : {}
  const type =
    typeof record.__type === 'string'
      ? record.__type
      : (response.headers.get('x-amzn-errortype') ?? undefined)
  const rawMessage =
    typeof record.message === 'string'
      ? record.message
      : typeof record.Message === 'string'
        ? record.Message
        : undefined
  const message = rawMessage
    ? redact(rawMessage, sensitive).slice(0, MAX_REASON_LENGTH) || undefined
    : undefined
  const body: AwsSecretsErrorBody | undefined =
    type || message
      ? { ...(type ? { __type: type } : {}), ...(message ? { message } : {}) }
      : undefined
  return new AwsSecretsApiError(response.status, sanitizeErrorCode(type), body)
}

/**
 * Calls one Secrets Manager operation: POSTs the JSON payload to the endpoint,
 * signed with SigV4, with a deadline and without following redirects (a
 * redirect would forward the signed request and its body to another URL).
 *
 * @param config - Configuration resolved for this operation.
 * @param target - The operation, sent as `X-Amz-Target: secretsmanager.<target>`.
 * @param payload - The JSON request body.
 * @param sensitive - Values the payload carries that an error must never quote.
 * @returns The parsed JSON reply (`undefined` for an empty or non-JSON body).
 * @throws {AwsSecretsApiError} For a non-2xx reply.
 * @throws {Error} A credential-free failure when the exchange or reply read fails.
 */
export async function callSecretsManager(
  config: ResolvedAwsSecretsConfig,
  target: AwsSecretsTarget,
  payload: Readonly<Record<string, unknown>>,
  sensitive: readonly string[] = [],
): Promise<unknown> {
  const url = `${config.baseUrl}/`
  const body = JSON.stringify(payload)
  const headers = signAwsRequest({
    method: 'POST',
    url,
    headers: { 'Content-Type': CONTENT_TYPE, 'X-Amz-Target': `${SERVICE}.${target}` },
    body,
    credentials: config.credentials,
    region: config.region,
    service: SERVICE,
    date: new Date(),
  })

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    throw exchangeFailure('network request failed', error)
  }

  let text: string
  try {
    text = await response.text()
  } catch (error) {
    throw exchangeFailure('response could not be read', error)
  }
  if (!response.ok) throw apiError(response, text, sensitive)
  return parseJson(text)
}
