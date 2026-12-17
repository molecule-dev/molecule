/**
 * OFREP HTTP client — a thin `fetch` wrapper around the two OpenFeature Remote
 * Evaluation Protocol endpoints: one flag, and every flag for one context.
 *
 * @module
 */

import { createHash } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when transport.js is imported directly (not
// through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  OfrepContext,
  OfrepErrorBody,
  OfrepEvaluation,
  OpenFeatureApiErrorDetails,
  OpenFeatureAuthScheme,
  OpenFeatureClient,
  OpenFeatureFlagConfig,
} from './types.js'

/**
 * The OFREP bulk evaluation path, appended to the base URL. One flag is this
 * path plus `/{key}`. OFREP is a protocol, not a hosted service, so there is
 * no default base URL: `OPENFEATURE_BASE_URL` names your own flag backend.
 */
export const OFREP_EVALUATE_FLAGS_PATH = '/ofrep/v1/evaluate/flags'

/** Request timeout when `timeoutMs` is not configured: the 10 seconds the OFREP provider guideline sets. */
export const OPENFEATURE_DEFAULT_TIMEOUT_MS = 10_000

/** How many contexts keep their bulk result and `ETag` when `cacheSize` is not configured. */
export const OPENFEATURE_DEFAULT_CACHE_SIZE = 1_000

/**
 * The longest a `Retry-After` holds requests back, in milliseconds. A longer
 * value is shortened to this, so one bad header cannot switch flag evaluation
 * off for hours.
 */
export const OPENFEATURE_MAX_RETRY_AFTER_MS = 300_000

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'feature-flags-openfeature'

/** The longest `setTimeout` delay Node accepts, which `AbortSignal.timeout` shares. */
const MAX_TIMEOUT_MS = 2_147_483_647

/** How much of a non-JSON response body an error message quotes. */
const MAX_BODY_IN_MESSAGE = 300

/** Statuses that answer a request with a redirect. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/** Appended to errors that usually mean the base URL points at something that is not an OFREP backend. */
const BASE_URL_HINT =
  'check that OPENFEATURE_BASE_URL is the root URL of an OFREP backend (the part before /ofrep/v1)'

/**
 * A response from the OFREP backend that is not a usable evaluation: a non-2xx
 * status, a redirect, or a 2xx body that is not OFREP JSON.
 *
 * `status` is the HTTP status, `code` is the OpenFeature error code from the
 * body when it carried one (`INVALID_CONTEXT`, `TARGETING_KEY_MISSING`,
 * `PARSE_ERROR`, `GENERAL`) and `body` is the parsed error body. A 429 also
 * carries `retryAfterMs`. Deliberately NOT tagged with `statusCode` /
 * `errorKey`: the status describes OUR request to the flag backend (a 401 is a
 * bad key, a 429 our rate limit), not the caller's request to the app, so the
 * API middleware must fall through to its generic 500 rather than echo it.
 */
export class OpenFeatureApiError extends Error {
  /** HTTP status of the OFREP response. */
  readonly status: number
  /** OpenFeature error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: OfrepErrorBody | undefined
  /** After a 429: how long this bond sends no further request, in milliseconds. */
  readonly retryAfterMs: number | undefined

  /**
   * Builds the error from an OFREP response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (quoted in the message when the body had no `errorDetails`).
   * @param details - An error code, a retry delay and a hint the body did not carry.
   */
  constructor(
    status: number,
    body: OfrepErrorBody | undefined,
    rawBody: string,
    details: OpenFeatureApiErrorDetails = {},
  ) {
    const code = details.code ?? body?.errorCode
    const quoted = body?.errorDetails ?? rawBody.trim().slice(0, MAX_BODY_IN_MESSAGE)
    const explanation =
      quoted && details.hint
        ? `${quoted} (${details.hint})`
        : quoted || details.hint || 'no response body'
    super(`OFREP API error ${status}${code ? ` (${code})` : ''}: ${explanation}`)
    this.name = 'OpenFeatureApiError'
    this.status = status
    this.code = code
    this.body = body
    this.retryAfterMs = details.retryAfterMs
  }
}

/**
 * A setting that is present but unusable: a base URL that is not an absolute
 * http(s) URL, an unknown auth scheme, or an API key or header value that HTTP
 * does not allow. The message names the setting and never quotes its value.
 */
export class OpenFeatureConfigError extends Error {
  /**
   * Builds the error.
   * @param message - Which setting is wrong and what it must be.
   */
  constructor(message: string) {
    super(message)
    this.name = 'OpenFeatureConfigError'
  }
}

/** The bulk result kept for one request, with the `ETag` that revalidates it. */
interface CachedBulk {
  etag: string
  flags: readonly OfrepEvaluation[]
}

/** One request to the OFREP backend. */
interface OfrepRequest {
  baseUrl: string
  url: string
  headers: Headers
  body: string
  timeoutMs: number
}

/** The backend's answer, with its body read and parsed. */
interface OfrepReply {
  status: number
  ok: boolean
  headers: Headers
  text: string
  parsed: unknown
}

/** The settings one call runs with, read from the config and the environment. */
interface ResolvedConfig {
  baseUrl: string
  headers: Headers
  timeoutMs: number
  cacheSize: number
}

/** Errors `fetch` itself rejected with, so telemetry can tell them from local failures. */
const networkFailures = new WeakSet<object>()

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to OFREP's `{ key, errorCode, errorDetails }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): OfrepErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const body: OfrepErrorBody = {}
  if (typeof parsed.key === 'string') body.key = parsed.key
  if (typeof parsed.errorCode === 'string') body.errorCode = parsed.errorCode
  if (typeof parsed.errorDetails === 'string') body.errorDetails = parsed.errorDetails
  return body
}

/**
 * Narrows one parsed evaluation to the fields OFREP defines.
 * @param parsed - A JSON object from the response.
 * @param fallbackKey - The requested flag key, used when the object names none.
 * @returns The evaluation, or `undefined` when no flag key is known.
 */
const toEvaluation = (
  parsed: Record<string, unknown>,
  fallbackKey?: string,
): OfrepEvaluation | undefined => {
  const key = typeof parsed.key === 'string' ? parsed.key : fallbackKey
  if (key === undefined) return undefined
  const evaluation: OfrepEvaluation = { key }
  if ('value' in parsed) evaluation.value = parsed.value
  if (typeof parsed.reason === 'string') evaluation.reason = parsed.reason
  if (typeof parsed.variant === 'string') evaluation.variant = parsed.variant
  if (isRecord(parsed.metadata)) evaluation.metadata = parsed.metadata
  if (typeof parsed.errorCode === 'string') evaluation.errorCode = parsed.errorCode
  if (typeof parsed.errorDetails === 'string') evaluation.errorDetails = parsed.errorDetails
  return evaluation
}

/**
 * Reads a `Retry-After` header: a number of seconds, or a date (RFC 3339 or
 * an HTTP date).
 * @param value - The header value.
 * @param now - The current time in milliseconds.
 * @returns The delay in milliseconds, at most `OPENFEATURE_MAX_RETRY_AFTER_MS`, or `undefined` when the header is absent or unreadable.
 */
const parseRetryAfter = (value: string | null, now: number): number | undefined => {
  const text = value?.trim()
  if (!text) return undefined
  const delay = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now
  if (Number.isNaN(delay)) return undefined
  return Math.min(Math.max(delay, 0), OPENFEATURE_MAX_RETRY_AFTER_MS)
}

/**
 * Resolves the base URL on each call (late secrets resolution is honored).
 * A URL that already ends in `/ofrep` or `/ofrep/v1` is accepted and trimmed.
 * @param config - The provider configuration.
 * @returns The base URL without a trailing slash or `/ofrep/v1` suffix.
 * @throws {Error} The tagged `config.notConfigured` error when no base URL is set.
 * @throws {OpenFeatureConfigError} When the base URL is not a usable http(s) URL.
 */
const resolveBaseUrl = (config: OpenFeatureFlagConfig): string => {
  const raw = (
    config.baseUrl ||
    process.env.OPENFEATURE_BASE_URL ||
    process.env.OFREP_BASE_URL ||
    ''
  ).trim()
  if (!raw) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque network failure against a guessed host.
    throw configNotConfiguredError('OPENFEATURE_BASE_URL', 'feature flag evaluation')
  }
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new OpenFeatureConfigError(
      'OPENFEATURE_BASE_URL must be an absolute http(s) URL such as https://flags.example.com',
    )
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new OpenFeatureConfigError(
      'OPENFEATURE_BASE_URL must not carry credentials, a query string or a fragment; put the key in OPENFEATURE_API_KEY',
    )
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/ofrep(?:\/v1)?$/, '')
  return `${url.origin}${path.replace(/\/+$/, '')}`
}

/**
 * Resolves how the API key is sent.
 * @param config - The provider configuration.
 * @returns The auth scheme (`'bearer'` unless configured otherwise).
 * @throws {OpenFeatureConfigError} When the configured scheme is neither `bearer` nor `api-key`.
 */
const resolveAuthScheme = (config: OpenFeatureFlagConfig): OpenFeatureAuthScheme => {
  const configured = (config.authScheme || process.env.OPENFEATURE_AUTH_SCHEME || '').trim()
  const scheme = (configured || 'bearer').toLowerCase().replace(/[^a-z]/g, '')
  if (scheme === 'bearer') return 'bearer'
  if (scheme === 'apikey' || scheme === 'xapikey') return 'api-key'
  throw new OpenFeatureConfigError("OPENFEATURE_AUTH_SCHEME must be 'bearer' or 'api-key'")
}

/**
 * Builds the request headers: JSON content negotiation, the API key in the
 * configured scheme, then the configured extra headers (which win).
 * @param config - The provider configuration.
 * @returns The headers for one request.
 * @throws {OpenFeatureConfigError} When the key or a header is not valid in an HTTP header.
 */
const resolveHeaders = (config: OpenFeatureFlagConfig): Headers => {
  const entries: [string, string][] = [
    ['Accept', 'application/json'],
    ['Content-Type', 'application/json'],
  ]
  const apiKey = (
    config.apiKey ||
    process.env.OPENFEATURE_API_KEY ||
    process.env.OFREP_API_KEY ||
    ''
  ).trim()
  if (apiKey) {
    entries.push(
      resolveAuthScheme(config) === 'bearer'
        ? ['Authorization', `Bearer ${apiKey}`]
        : ['X-API-Key', apiKey],
    )
  }
  entries.push(...Object.entries(config.headers ?? {}))

  const headers = new Headers()
  for (const [name, value] of entries) {
    try {
      headers.set(name, value)
    } catch (_error) {
      // Intentional: the runtime's own error quotes the rejected value, which
      // here is a credential, so it is replaced by one that names no value.
      throw new OpenFeatureConfigError(
        'OPENFEATURE_API_KEY or a configured header (its name or value) holds a character HTTP headers do not allow, such as a line break',
      )
    }
  }
  return headers
}

/**
 * Resolves every setting for one call. The environment is read HERE — never
 * at import time — so a value resolved into `process.env` after this module
 * is imported (a secrets bond resolving at startup) is the one used.
 * @param config - The provider configuration.
 * @returns The settings for this call.
 */
const resolveConfig = (config: OpenFeatureFlagConfig): ResolvedConfig => {
  const { timeoutMs, cacheSize } = config
  return {
    baseUrl: resolveBaseUrl(config),
    headers: resolveHeaders(config),
    timeoutMs:
      timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? Math.min(Math.ceil(timeoutMs), MAX_TIMEOUT_MS)
        : OPENFEATURE_DEFAULT_TIMEOUT_MS,
    cacheSize:
      cacheSize !== undefined && Number.isFinite(cacheSize) && cacheSize >= 0
        ? Math.floor(cacheSize)
        : OPENFEATURE_DEFAULT_CACHE_SIZE,
  }
}

/**
 * Serializes the request body.
 * @param context - Who the flags are evaluated for.
 * @returns The JSON body OFREP expects: `{ "context": { … } }`.
 */
const toBody = (context: OfrepContext): string => JSON.stringify({ context })

/**
 * Identifies a bulk request for the cache: same URL, same headers (so same
 * credentials) and same context. A digest, so no credential is kept as a key.
 * @param request - The request, before `If-None-Match` is added.
 * @returns A hex digest.
 */
const cacheKeyOf = (request: OfrepRequest): string => {
  const hash = createHash('sha256').update(request.url)
  for (const [name, value] of request.headers) hash.update(`\0${name}\0${value}`)
  return hash.update(`\0${request.body}`).digest('hex')
}

/**
 * Names a failure's class for telemetry. Class-stable by construction: never a
 * message, a flag key or a context value.
 * @param error - The thrown value.
 * @returns The class name to report.
 */
const failureName = (error: unknown): string => {
  if (error instanceof OpenFeatureApiError) return `OpenFeatureHttp${error.status}`
  if (error instanceof OpenFeatureConfigError) return error.name
  if (!isRecord(error)) return 'OpenFeatureError'
  if (error.errorKey === 'config.notConfigured') return 'OpenFeatureNotConfigured'
  if (!networkFailures.has(error)) return 'OpenFeatureError'
  return error.name === 'TimeoutError' || error.name === 'AbortError'
    ? 'OpenFeatureTimeout'
    : 'OpenFeatureNetworkError'
}

/**
 * Runs one client operation and reports its failure before rethrowing it.
 * @param operation - The operation's name in telemetry.
 * @param run - The operation.
 * @returns What the operation resolves with.
 */
const tracked = async <T>(operation: string, run: () => Promise<T>): Promise<T> => {
  try {
    return await run()
  } catch (error) {
    const detail = error instanceof OpenFeatureApiError ? error.code : undefined
    trackBondFailure({
      bond: BOND,
      operation,
      error: { name: failureName(error) },
      ...(detail ? { detail } : {}),
    })
    throw error
  }
}

/**
 * Creates an OFREP client. Nothing is configured up front: the base URL, key
 * and headers are resolved on every call. Each client keeps its own bulk
 * result cache and its own `Retry-After` hold.
 *
 * @param config - Optional configuration; omitted fields come from the environment.
 * @returns The OFREP client.
 */
export const createClient = (config: OpenFeatureFlagConfig = {}): OpenFeatureClient => {
  /** Bulk results by request digest, least recently used first. */
  const cache = new Map<string, CachedBulk>()
  /** Per base URL: the time before which a 429's `Retry-After` forbids a request. */
  const heldUntil = new Map<string, number>()

  /** Stores a bulk result as the most recently used, dropping the oldest past the limit. */
  const remember = (key: string, entry: CachedBulk, limit: number): void => {
    cache.delete(key)
    cache.set(key, entry)
    for (const oldest of cache.keys()) {
      if (cache.size <= limit) break
      cache.delete(oldest)
    }
  }

  /** Sends one request, unless a 429 is still holding requests to this backend back. */
  const send = async (request: OfrepRequest): Promise<OfrepReply> => {
    const until = heldUntil.get(request.baseUrl)
    if (until !== undefined) {
      const remaining = until - Date.now()
      if (remaining > 0) {
        throw new OpenFeatureApiError(429, undefined, '', {
          retryAfterMs: remaining,
          hint: 'still inside the Retry-After window of an earlier 429, so no request was sent',
        })
      }
      heldUntil.delete(request.baseUrl)
    }

    let response: Response
    let text: string
    try {
      response = await fetch(request.url, {
        method: 'POST',
        // Never followed: a redirect would resend the key to another URL, and
        // a followed 301/302 turns the POST into a GET with no context.
        redirect: 'manual',
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(request.timeoutMs),
      })
      text = response.status === 304 ? '' : await response.text()
    } catch (error) {
      if (isRecord(error)) networkFailures.add(error)
      throw error
    }
    const parsed = parseJson(text)

    if (response.status === 429) {
      const retryAfterMs = parseRetryAfter(response.headers.get('Retry-After'), Date.now())
      if (retryAfterMs) heldUntil.set(request.baseUrl, Date.now() + retryAfterMs)
      throw new OpenFeatureApiError(429, toErrorBody(parsed), text, { retryAfterMs })
    }
    if (REDIRECT_STATUSES.has(response.status) || response.type === 'opaqueredirect') {
      throw new OpenFeatureApiError(response.status, toErrorBody(parsed), text, {
        hint: 'the backend answered with a redirect, which is not followed; set OPENFEATURE_BASE_URL to the final URL',
      })
    }
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      text,
      parsed,
    }
  }

  return {
    evaluateFlag: (key, context = {}) =>
      tracked('evaluateFlag', async () => {
        // An empty key would address the bulk endpoint; no flag has that key.
        if (!key) {
          return { key, errorCode: 'FLAG_NOT_FOUND', errorDetails: 'The flag key is empty.' }
        }
        const { baseUrl, headers, timeoutMs } = resolveConfig(config)
        const reply = await send({
          baseUrl,
          url: `${baseUrl}${OFREP_EVALUATE_FLAGS_PATH}/${encodeURIComponent(key)}`,
          headers,
          body: toBody(context),
          timeoutMs,
        })
        if (reply.status === 404) {
          const body = toErrorBody(reply.parsed)
          // Only the protocol's own "no such flag" answer is a result. Any
          // other 404 is a wrong base URL, which must not read as "flag off".
          if (body?.errorCode !== 'FLAG_NOT_FOUND') {
            throw new OpenFeatureApiError(404, body, reply.text, { hint: BASE_URL_HINT })
          }
          return {
            key,
            errorCode: 'FLAG_NOT_FOUND',
            ...(body.errorDetails ? { errorDetails: body.errorDetails } : {}),
          }
        }
        if (!reply.ok) {
          throw new OpenFeatureApiError(reply.status, toErrorBody(reply.parsed), reply.text)
        }
        const evaluation = isRecord(reply.parsed) ? toEvaluation(reply.parsed, key) : undefined
        if (!evaluation) {
          throw new OpenFeatureApiError(reply.status, undefined, reply.text, {
            code: 'PARSE_ERROR',
            hint: `the response is not an OFREP evaluation; ${BASE_URL_HINT}`,
          })
        }
        return evaluation
      }),

    evaluateFlags: (context = {}) =>
      tracked('evaluateFlags', async () => {
        const { baseUrl, headers, timeoutMs, cacheSize } = resolveConfig(config)
        const request: OfrepRequest = {
          baseUrl,
          url: `${baseUrl}${OFREP_EVALUATE_FLAGS_PATH}`,
          headers,
          body: toBody(context),
          timeoutMs,
        }
        const cacheKey = cacheSize > 0 ? cacheKeyOf(request) : undefined
        const cached = cacheKey === undefined ? undefined : cache.get(cacheKey)
        if (cached) headers.set('If-None-Match', cached.etag)

        const reply = await send(request)
        if (reply.status === 304) {
          if (cacheKey === undefined || !cached) {
            throw new OpenFeatureApiError(304, undefined, '', {
              code: 'PARSE_ERROR',
              hint: 'the backend answered 304 Not Modified to a request that sent no If-None-Match',
            })
          }
          remember(cacheKey, cached, cacheSize)
          return cached.flags
        }
        if (!reply.ok) {
          throw new OpenFeatureApiError(
            reply.status,
            toErrorBody(reply.parsed),
            reply.text,
            reply.status === 404 ? { hint: BASE_URL_HINT } : {},
          )
        }
        if (!isRecord(reply.parsed) || !Array.isArray(reply.parsed.flags)) {
          throw new OpenFeatureApiError(reply.status, undefined, reply.text, {
            code: 'PARSE_ERROR',
            hint: `the response is not an OFREP bulk evaluation; ${BASE_URL_HINT}`,
          })
        }
        const flags = reply.parsed.flags.flatMap((entry: unknown): OfrepEvaluation[] => {
          const evaluation = isRecord(entry) ? toEvaluation(entry) : undefined
          return evaluation ? [evaluation] : []
        })
        if (cacheKey !== undefined) {
          const etag = reply.headers.get('ETag')
          if (etag) remember(cacheKey, { etag, flags }, cacheSize)
          else cache.delete(cacheKey)
        }
        return flags
      }),
  }
}
