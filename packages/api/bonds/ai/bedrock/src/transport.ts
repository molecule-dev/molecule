/**
 * Amazon Bedrock HTTP transport — one SigV4-signed `fetch` against the
 * Bedrock Runtime REST API, with no AWS SDK in between.
 *
 * This is the bond's vendor boundary: every request the bond sends goes
 * through {@link bedrockFetch}, which signs it when it is sent, turns a non-2xx
 * response into a {@link BedrockApiError} and reports each failure to
 * `trackBondFailure` before throwing it. Credentials, region and base URL are
 * read when a request is made, never at import time.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { BEDROCK_DEFAULT_REGION, BEDROCK_SIGNING_SERVICE } from './constants.js'
import { BedrockApiError } from './errors.js'
import { signAwsRequest } from './sigv4.js'
import type { BedrockConfig, BedrockCredentials, BedrockErrorBody } from './types.js'
import { isRecord, parseRetryAfterSeconds } from './utilities.js'

const logger = getLogger()

/** This bond's capability id in `bond.failure` telemetry. */
const BOND = 'ai-bedrock'

/** What every AWS region name looks like (`us-east-1`, `us-gov-west-1`, `ap-southeast-2`). */
const REGION_PATTERN = /^[a-z]{2}(-[a-z]+)+-\d+$/

/** One signed request to the Bedrock Runtime API. */
export interface BedrockRequest {
  /** What the bond is doing, as recorded in failure telemetry (`chat`). */
  operation: string
  /** The full request URL (see {@link converseUrl}). */
  url: string
  /** The JSON request body, already serialized (it is hashed into the signature). */
  body: string
  /** The credentials to sign with. */
  credentials: BedrockCredentials
  /** The region in the signature's credential scope. */
  region: string
  /** Extra request headers (signed along with the rest). */
  headers?: Record<string, string>
  /** The CALLER's cancellation signal. Its abort is rethrown and never recorded as a failure. */
  signal?: AbortSignal
  /** The bond's own deadline, used when the caller passed no signal. */
  deadline?: AbortSignal
}

/**
 * Record one failed Bedrock operation. The error is reported by a
 * class-stable name only: the request body (the conversation) is never part of
 * it, and AWS's own message can name the account or the model ARN.
 *
 * @param operation - What the bond was doing.
 * @param name - The failure class (`BedrockHttp429`, `BedrockNetworkError`, …).
 * @param detail - The AWS error type, when there was one.
 */
export function trackBedrockFailure(operation: string, name: string, detail?: string): void {
  trackBondFailure({ bond: BOND, operation, error: { name }, ...(detail ? { detail } : {}) })
}

/**
 * Resolve the AWS credentials on each call — never at import time — so keys
 * resolved into `process.env` after this module is imported (a secrets bond
 * resolving at startup) are the ones used on the next request. An access key
 * passed in config uses only the config's session token: an environment
 * token belongs to the environment's key pair, and mixing them fails every
 * signature.
 *
 * @param config - Credentials that override the environment.
 * @param operation - The operation to report when a key is missing.
 * @returns The credentials to sign with.
 * @throws {Error} The tagged config-missing error (503, `config.notConfigured`) naming `AWS_ACCESS_KEY_ID` or `AWS_SECRET_ACCESS_KEY`.
 */
export function resolveCredentials(
  config: Pick<BedrockConfig, 'accessKeyId' | 'secretAccessKey' | 'sessionToken'>,
  operation: string,
): BedrockCredentials {
  /** Report and throw the tagged config-missing error for one key. */
  const missing = (key: string): never => {
    trackBedrockFailure(operation, 'BedrockNotConfigured')
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque 403 from an unsigned request.
    throw configNotConfiguredError(key, 'Amazon Bedrock AI chat')
  }
  const accessKeyId =
    config.accessKeyId || process.env.AWS_ACCESS_KEY_ID || missing('AWS_ACCESS_KEY_ID')
  const secretAccessKey =
    config.secretAccessKey || process.env.AWS_SECRET_ACCESS_KEY || missing('AWS_SECRET_ACCESS_KEY')
  const sessionToken = config.accessKeyId ? config.sessionToken : process.env.AWS_SESSION_TOKEN
  return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }
}

/**
 * Resolve the AWS region on each call: the override, then `BEDROCK_REGION`,
 * then `AWS_REGION`, then `us-east-1`. The region becomes part of the endpoint
 * host name, so anything that is not a region name is refused.
 *
 * @param override - A configured region that wins over the environment.
 * @returns The region.
 * @throws {Error} When the value is not an AWS region name.
 */
export function resolveRegion(override?: string): string {
  const region = (
    override ||
    process.env.BEDROCK_REGION ||
    process.env.AWS_REGION ||
    BEDROCK_DEFAULT_REGION
  ).trim()
  if (!REGION_PATTERN.test(region)) {
    throw new Error(
      `"${region}" is not an AWS region name (for example us-east-1). Set BEDROCK_REGION or AWS_REGION to the region your Bedrock models are enabled in.`,
    )
  }
  return region
}

/**
 * Resolve the Bedrock Runtime base URL on each call: the override, then
 * `BEDROCK_BASE_URL`, then the regional endpoint
 * (`https://bedrock-runtime.<region>.amazonaws.com`, `.amazonaws.com.cn` in the
 * China regions). A trailing slash is trimmed.
 *
 * @param override - A configured base URL that wins over the environment.
 * @param region - The resolved region, used for the default endpoint.
 * @returns The base URL without a trailing slash.
 */
export function resolveBaseUrl(override: string | undefined, region: string): string {
  const explicit = override || process.env.BEDROCK_BASE_URL
  if (explicit) return explicit.trim().replace(/\/+$/, '')
  const suffix = region.startsWith('cn-') ? 'amazonaws.com.cn' : 'amazonaws.com'
  return `https://bedrock-runtime.${region}.${suffix}`
}

/**
 * Build the Converse (or ConverseStream) URL for a model. The model id is
 * percent-encoded as ONE path segment, so an inference profile or
 * provisioned-throughput ARN (which holds `:` and `/`) addresses the right
 * resource.
 *
 * @param baseUrl - The resolved base URL.
 * @param modelId - A model id, inference profile id or ARN.
 * @param stream - Whether to call `converse-stream`.
 * @returns The request URL.
 */
export function converseUrl(baseUrl: string, modelId: string, stream: boolean): string {
  return `${baseUrl}/model/${encodeURIComponent(modelId)}/${stream ? 'converse-stream' : 'converse'}`
}

/**
 * Read the AWS error type a rejected response names: the `x-amzn-ErrorType`
 * header (`ThrottlingException:http://…`) or the body's `__type`
 * (`com.amazon.coral.validate#ValidationException`).
 *
 * @param header - The `x-amzn-errortype` header value, or `null`.
 * @param body - The parsed error body.
 * @returns The bare error type, or `undefined` when neither carried one.
 */
function errorCodeOf(
  header: string | null,
  body: BedrockErrorBody | undefined,
): string | undefined {
  const raw = header?.split(':')[0]?.trim() || body?.type
  if (!raw) return undefined
  const bare = raw.slice(raw.lastIndexOf('#') + 1).split(':')[0]
  return bare || undefined
}

/**
 * Narrow a rejected response's text to Bedrock's `{ message, __type }` shape
 * (some AWS front ends write `Message`).
 *
 * @param text - The raw response text.
 * @returns The error body, or `undefined` when the body was empty, not JSON or carried neither field.
 */
export function parseErrorBody(text: string): BedrockErrorBody | undefined {
  if (!text) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (a gateway's HTML page, plain text) is
    // reported by the caller through the raw text, so there is nothing to log.
    return undefined
  }
  if (!isRecord(parsed)) return undefined
  const message =
    typeof parsed.message === 'string'
      ? parsed.message
      : typeof parsed.Message === 'string'
        ? parsed.Message
        : undefined
  const type = typeof parsed.__type === 'string' ? parsed.__type : undefined
  if (message === undefined && type === undefined) return undefined
  return { ...(message !== undefined ? { message } : {}), ...(type ? { type } : {}) }
}

/**
 * Build the error for a non-2xx response, reading its body once.
 *
 * @param response - The rejected response.
 * @param request - The request it answered.
 * @returns The error to throw.
 */
async function toApiError(response: Response, request: BedrockRequest): Promise<BedrockApiError> {
  let text = ''
  try {
    text = await response.text()
  } catch (error) {
    // The caller's own cancellation ends the request with their reason. Any
    // other unreadable body (a connection reset while the error document
    // streams) only loses the detail: the status is already known.
    if (request.signal?.aborted) throw error
    logger.debug('Bedrock error body could not be read', { status: response.status, error })
  }
  const body = parseErrorBody(text)
  return new BedrockApiError(
    response.status,
    errorCodeOf(response.headers.get('x-amzn-errortype'), body),
    body,
    text,
    parseRetryAfterSeconds(response.headers.get('retry-after')),
  )
}

/**
 * Sign and send one POST to the Bedrock Runtime API.
 *
 * The request is signed here, at send time, so each retry carries a fresh
 * `x-amz-date`. Each failure is reported to `trackBondFailure` before it is
 * thrown, except the caller's own abort, which is not a Bedrock failure.
 * Redirects are refused (`redirect: 'error'`): a signed request is never
 * replayed against a host it was not signed for.
 *
 * @param request - The request to send.
 * @returns The 2xx response, its body unread.
 * @throws {BedrockApiError} When Bedrock answers with a non-2xx status.
 * @throws {Error} The runtime's own error when no response arrived (DNS, TLS, a reset connection, the deadline).
 */
export async function bedrockFetch(request: BedrockRequest): Promise<Response> {
  const headers = signAwsRequest(
    {
      method: 'POST',
      url: request.url,
      headers: { 'content-type': 'application/json', ...request.headers },
      body: request.body,
    },
    { credentials: request.credentials, region: request.region, service: BEDROCK_SIGNING_SERVICE },
  )

  let response: Response
  try {
    response = await fetch(request.url, {
      method: 'POST',
      redirect: 'error',
      headers,
      body: request.body,
      signal: request.signal ?? request.deadline,
    })
  } catch (error) {
    if (!request.signal?.aborted) {
      trackBedrockFailure(
        request.operation,
        request.deadline?.aborted ? 'BedrockTimeout' : 'BedrockNetworkError',
      )
    }
    throw error
  }
  if (response.ok) return response

  const error = await toApiError(response, request)
  trackBedrockFailure(request.operation, `BedrockHttp${error.status}`, error.code)
  throw error
}
