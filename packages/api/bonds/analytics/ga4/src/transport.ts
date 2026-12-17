/**
 * Measurement Protocol HTTP client — a thin `fetch` wrapper around
 * `POST /mp/collect` and the validation server's `POST /debug/mp/collect`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { normalizeGa4EventName } from './normalize.js'
import type {
  Ga4Client,
  Ga4CollectRequest,
  Ga4Connection,
  Ga4ConnectionOptions,
  Ga4ErrorBody,
  Ga4ValidationMessage,
} from './types.js'

/** Google Analytics' collection origin. Override with `GA4_BASE_URL` (EU: `https://region1.google-analytics.com`). */
export const GA4_DEFAULT_BASE_URL = 'https://www.google-analytics.com'

/** Most events GA4 accepts in one request. */
export const GA4_MAX_EVENTS_PER_REQUEST = 25

/** A request body must be smaller than this many bytes (GA4's 130 kB limit). */
export const GA4_MAX_BODY_BYTES = 130_000

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'analytics-ga4'
/** What a missing secret disables, as the config-missing error words it. */
const CAPABILITY = 'Google Analytics 4 tracking'
const DEFAULT_TIMEOUT_MS = 10_000
/** The most response text quoted in an error message. */
const MAX_DETAIL_LENGTH = 300
/** The name `trackBondFailure`'s `bond.failure` event has once this bond sends it. */
const FAILURE_EVENT = normalizeGa4EventName('bond.failure')

/**
 * A non-2xx response from Google Analytics.
 *
 * `status` is the HTTP status, `code` is Google's machine-readable error
 * status (e.g. `INVALID_ARGUMENT`) when the body carried one, and `body` is
 * the parsed error body when the response was JSON (Google's own error pages
 * are HTML). Deliberately NOT tagged with `statusCode` / `errorKey`: the
 * status describes OUR request to Google, not the caller's request to the
 * app, so the API middleware must fall through to its generic 500 rather than
 * echo it. The API secret never appears in the message or the body.
 */
export class Ga4ApiError extends Error {
  /** HTTP status of the response. */
  readonly status: number
  /** Google's error status from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: Ga4ErrorBody | undefined

  /**
   * Builds the error from a refused response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text, with the API secret already removed.
   */
  constructor(status: number, body: Ga4ErrorBody | undefined, rawBody: string) {
    const code = body?.error?.status
    // `||`, not `??`: an empty message or `<title></title>` falls through to the next source.
    const detail =
      body?.error?.message ||
      /<title>([^<]*)<\/title>/i.exec(rawBody)?.[1]?.trim() ||
      rawBody.trim().slice(0, MAX_DETAIL_LENGTH) ||
      'no response body'
    super(`Google Analytics 4 API error ${status}${code ? ` (${code})` : ''}: ${detail}`)
    this.name = 'Ga4ApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * GA4's validation server found problems with a request. `messages` holds
 * every finding (`fieldPath`, `description`, `validationCode`).
 */
export class Ga4ValidationError extends Error {
  /** Google's findings, in the order it reported them. */
  readonly messages: Ga4ValidationMessage[]

  /**
   * Builds the error from the validation server's findings.
   * @param messages - The findings (at least one).
   */
  constructor(messages: Ga4ValidationMessage[]) {
    const [first] = messages
    const where = first?.fieldPath ? ` at ${first.fieldPath}` : ''
    super(
      `Google Analytics 4 validation failed with ${messages.length} finding(s): ` +
        `${first?.validationCode ?? 'UNKNOWN'}${where}: ${first?.description ?? 'no description'}`,
    )
    this.name = 'Ga4ValidationError'
    this.messages = messages
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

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
    // Intentional: a non-JSON body (Google's HTML error page) is reported by
    // the caller via the raw text, so there is nothing to log here.
    return undefined
  }
}

/**
 * Narrows a parsed error response to Google's `{ error: { code, message, status } }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): Ga4ErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  if (!isRecord(parsed.error)) return {}
  const { code, message, status } = parsed.error
  return {
    error: {
      code: typeof code === 'number' ? code : undefined,
      message: typeof message === 'string' ? message : undefined,
      status: typeof status === 'string' ? status : undefined,
    },
  }
}

/**
 * Removes the API secret from text. The secret travels in the query string,
 * and Google's own 404 / 405 pages print the full request URL back.
 * @param text - Response text.
 * @param secret - The API secret.
 * @returns The text with every copy of the secret replaced.
 */
const redact = (text: string, secret: string): string =>
  [secret, encodeURIComponent(secret)].reduce(
    (cleaned, copy) => cleaned.split(copy).join('[api_secret]'),
    text,
  )

/**
 * The first value that is not blank, trimmed. A blank option (`''`, `'  '`)
 * falls through to the environment instead of hiding it.
 * @param values - Candidates, in priority order.
 * @returns The first non-blank value, or `''`.
 */
const firstSet = (...values: Array<string | undefined>): string =>
  values.map((value) => (value ?? '').trim()).find(Boolean) ?? ''

/**
 * Whether a base URL can have `/mp/collect?…` appended safely. Checked before
 * anything is sent: `fetch` quotes an unparseable URL — API secret included —
 * in its error message, which would then reach the logs.
 * @param baseUrl - The resolved base URL.
 * @returns `true` for an absolute http(s) URL with no query, hash or credentials.
 */
const isHttpBase = (baseUrl: string): boolean => {
  if (!URL.canParse(baseUrl)) return false
  const url = new URL(baseUrl)
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  )
}

/**
 * Resolves where a request goes: each value comes from the options, then the
 * environment (`GA4_MEASUREMENT_ID`, `GA4_API_SECRET`, `GA4_BASE_URL`), then
 * the default. Read on every request — never cached — so a secret resolved
 * into `process.env` after import is honored. A base URL that already ends in
 * `/mp/collect` is accepted.
 *
 * @param options - Values that override the environment.
 * @returns The resolved connection.
 * @throws {Error} The tagged config-missing error (503, `config.notConfigured`) naming the missing secret, or a plain error when the base URL is not an http(s) URL.
 */
export function resolveGa4Connection(options: Ga4ConnectionOptions = {}): Ga4Connection {
  const measurementId = firstSet(options.measurementId, process.env.GA4_MEASUREMENT_ID)
  if (!measurementId) throw configNotConfiguredError('GA4_MEASUREMENT_ID', CAPABILITY)
  const apiSecret = firstSet(options.apiSecret, process.env.GA4_API_SECRET)
  if (!apiSecret) throw configNotConfiguredError('GA4_API_SECRET', CAPABILITY)
  const baseUrl = (firstSet(options.baseUrl, process.env.GA4_BASE_URL) || GA4_DEFAULT_BASE_URL)
    .replace(/\/+$/, '')
    .replace(/(\/debug)?\/mp\/collect$/, '')
  if (!isHttpBase(baseUrl)) {
    // The value is not quoted: a URL with a password in it must not reach the logs either.
    throw new Error(
      `GA4_BASE_URL (or the baseUrl option) must be an http(s) URL with no query, hash or credentials, such as ${GA4_DEFAULT_BASE_URL} or https://region1.google-analytics.com.`,
    )
  }
  const timeoutMs = options.timeoutMs
  return {
    measurementId,
    apiSecret,
    baseUrl,
    timeoutMs:
      timeoutMs !== undefined && Number.isFinite(timeoutMs)
        ? Math.max(100, timeoutMs)
        : DEFAULT_TIMEOUT_MS,
  }
}

/**
 * Whether a request carries nothing but this bond's own failure reports. When
 * GA4 is the bonded analytics provider, `trackBondFailure` sends its
 * `bond.failure` event back through this client; reporting that request's
 * failure too would queue a new report for as long as Google stays unreachable.
 * @param request - The request that failed.
 * @returns `true` when every event is a failure report about this bond.
 */
const reportsOwnFailure = (request: Ga4CollectRequest): boolean => {
  const events = request.events ?? []
  return (
    events.length > 0 &&
    events.every((event) => event.name === FAILURE_EVENT && event.params?.bond === BOND)
  )
}

/**
 * POSTs one body and reads the answer.
 * @param connection - The resolved connection.
 * @param body - The JSON body.
 * @param validate - Send to the validation server instead of the collect endpoint.
 * @returns The HTTP status and the response text (API secret removed).
 */
async function exchange(
  connection: Ga4Connection,
  body: string,
  validate: boolean,
): Promise<{ status: number; text: string }> {
  const { baseUrl, measurementId, apiSecret, timeoutMs } = connection
  const query = `measurement_id=${encodeURIComponent(measurementId)}&api_secret=${encodeURIComponent(apiSecret)}`
  const response = await fetch(`${baseUrl}${validate ? '/debug' : ''}/mp/collect?${query}`, {
    method: 'POST',
    // A redirect would carry the API secret in the URL to wherever it points.
    redirect: 'error',
    headers: { 'Content-Type': 'application/json' },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = redact(await response.text(), apiSecret)
  if (!response.ok) throw new Ga4ApiError(response.status, toErrorBody(parseJson(text)), text)
  return { status: response.status, text }
}

/**
 * Sends one request. Environment and limits are checked before anything is
 * sent; a vendor or network failure is reported through `trackBondFailure`
 * before it is rethrown.
 * @param request - The request body.
 * @param options - Connection overrides.
 * @param validate - Send to the validation server with strict validation.
 * @returns The HTTP status and the response text.
 */
async function deliver(
  request: Ga4CollectRequest,
  options: Ga4ConnectionOptions,
  validate: boolean,
): Promise<{ status: number; text: string }> {
  const connection = resolveGa4Connection(options)
  // Google answers 204 for a request over either limit and discards it, so
  // the only place the caller can learn about it is here.
  const events = request.events?.length ?? 0
  if (events > GA4_MAX_EVENTS_PER_REQUEST) {
    throw new RangeError(
      `A GA4 request carries at most ${GA4_MAX_EVENTS_PER_REQUEST} events; this one has ${events}.`,
    )
  }
  const body = JSON.stringify(
    validate ? { ...request, validation_behavior: 'ENFORCE_RECOMMENDATIONS' } : request,
  )
  if (Buffer.byteLength(body) >= GA4_MAX_BODY_BYTES) {
    throw new RangeError(`A GA4 request body must be smaller than ${GA4_MAX_BODY_BYTES} bytes.`)
  }
  try {
    return await exchange(connection, body, validate)
  } catch (error) {
    if (!reportsOwnFailure(request)) {
      const name = error instanceof Ga4ApiError ? `Ga4Http${error.status}` : 'Ga4NetworkError'
      trackBondFailure({ bond: BOND, operation: validate ? 'validate' : 'send', error: { name } })
    }
    throw error
  }
}

/**
 * Reads the validation server's findings out of its response.
 * @param status - HTTP status of the response.
 * @param text - The response text.
 * @returns The findings; empty when the request is valid.
 * @throws {Ga4ApiError} When the response holds no `validationMessages` list, so an unreadable answer never reads as "valid".
 */
const toValidationMessages = (status: number, text: string): Ga4ValidationMessage[] => {
  const parsed = parseJson(text)
  if (!isRecord(parsed) || !Array.isArray(parsed.validationMessages)) {
    throw new Ga4ApiError(
      status,
      undefined,
      'the validation server answered without a validationMessages list',
    )
  }
  return parsed.validationMessages.filter(isRecord).map((message) => ({
    fieldPath: typeof message.fieldPath === 'string' ? message.fieldPath : undefined,
    description: typeof message.description === 'string' ? message.description : undefined,
    validationCode: typeof message.validationCode === 'string' ? message.validationCode : undefined,
  }))
}

/**
 * The shared client. Environment is read INSIDE each call — never at import
 * time — so a `GA4_MEASUREMENT_ID` / `GA4_API_SECRET` / `GA4_BASE_URL`
 * resolved into `process.env` after this module is imported (a secrets bond
 * resolving at startup) is the value used on the next request.
 */
const client: Ga4Client = {
  async send(request, options = {}) {
    const { status } = await deliver(request, options, false)
    return { status }
  },
  async validate(request, options = {}) {
    const { status, text } = await deliver(request, options, true)
    return toValidationMessages(status, text)
  },
}

/**
 * Returns the Measurement Protocol client. Nothing is configured up front:
 * the measurement ID, API secret and base URL are read on every request.
 *
 * `send()` posts one request as given: names and values are NOT normalized
 * and nothing is batched (use the provider for that). A request with more
 * than 25 events or a body of 130 kB or more throws a `RangeError` before
 * anything is sent.
 *
 * @returns The client.
 */
export const getClient = (): Ga4Client => client
