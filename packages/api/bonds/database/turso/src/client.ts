/**
 * The Turso HTTP client: resolves where and how to reach the database, and
 * sends one Hrana v2 pipeline request (`POST <base>/v2/pipeline`) with global
 * `fetch`, validating the response before anything reads it.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when client.js is imported directly (not through
// the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  TursoApiError,
  type TursoErrorBody,
  TursoNetworkError,
  TursoProtocolError,
} from './errors.js'
import { reportTursoFailure } from './telemetry.js'
import type {
  HranaCol,
  HranaError,
  HranaPipelineRequest,
  HranaPipelineResponse,
  HranaStmtResult,
  HranaStreamResult,
  HranaValue,
  TursoConfig,
} from './types.js'

/**
 * The Hrana v2 pipeline path, appended to the database's HTTP base URL. There is
 * no vendor-wide default base URL: every Turso database has its own hostname,
 * taken from `TURSO_DATABASE_URL` (or replaced by `TURSO_BASE_URL`).
 */
export const TURSO_PIPELINE_PATH = '/v2/pipeline'

/** How long one pipeline request may take before it is aborted, in milliseconds. */
export const TURSO_DEFAULT_TIMEOUT_MS = 30_000

/**
 * Where and how to send pipeline requests, resolved from config and environment.
 */
export interface TursoEndpoint {
  /** The full pipeline URL (`https://<host>/v2/pipeline`). */
  pipelineUrl: string
  /** The bearer token, or `undefined` for an unauthenticated loopback server. */
  authToken: string | undefined
  /** The per-request timeout in milliseconds. */
  timeoutMs: number
}

/**
 * Converts a Turso / libSQL database URL into the HTTP base URL the pipeline
 * endpoint lives under: `libsql://` and `wss://` become `https://`, `ws://`
 * becomes `http://`, and `libsql://…?tls=0` (the libSQL client's spelling for a
 * plain-HTTP server) becomes `http://`. Credentials, query and fragment are
 * dropped, and a trailing slash is trimmed.
 *
 * @param url - The database URL (`libsql://my-db-my-org.turso.io`).
 * @returns The HTTP base URL (`https://my-db-my-org.turso.io`).
 * @throws {Error} When the URL cannot be parsed or uses another scheme.
 */
export function toHttpUrl(url: string): string {
  const trimmed = url.trim()
  if (!URL.canParse(trimmed)) {
    // Neither the URL nor the parser's error (which quotes it) is echoed back:
    // a libSQL URL may embed a token (`?authToken=`).
    throw new Error(
      'The Turso database URL is not a valid URL. Expected the libsql:// URL `turso db show <database> --url` prints.',
    )
  }
  const parsed = new URL(trimmed)
  const plain = parsed.searchParams.get('tls') === '0'
  const schemes: Record<string, string> = {
    'libsql:': plain ? 'http:' : 'https:',
    'wss:': 'https:',
    'ws:': 'http:',
    'https:': 'https:',
    'http:': 'http:',
  }
  const scheme = schemes[parsed.protocol]
  if (!scheme || !parsed.host) {
    throw new Error(
      `The Turso database URL must be libsql://, https:// or http:// with a host (got "${parsed.protocol}").`,
    )
  }
  return `${scheme}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, '')
}

/**
 * Whether a hostname is this machine (a local `turso dev` server, which needs
 * no token).
 * @param hostname - The URL hostname.
 * @returns `true` for localhost, `*.localhost`, 127.0.0.0/8 and `[::1]`.
 */
const isLoopback = (hostname: string): boolean =>
  hostname === 'localhost' ||
  hostname.endsWith('.localhost') ||
  /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
  hostname === '[::1]'

/**
 * Resolves the endpoint for the next request. Reads the environment on EVERY
 * call (never at import time), so values a secrets bond resolves into
 * `process.env` after this module loads are used on the next query.
 *
 * Precedence: `config.baseUrl`, `config.url`, `TURSO_BASE_URL`, `TURSO_DATABASE_URL`
 * for the address; `config.authToken`, `TURSO_AUTH_TOKEN` for the token.
 *
 * @param config - Explicit configuration; anything omitted comes from the environment.
 * @returns The pipeline URL, token and timeout.
 * @throws {Error} The tagged `config.notConfigured` error when the URL is missing,
 *   or the token is missing for a non-loopback host.
 */
export function resolveEndpoint(config: TursoConfig = {}): TursoEndpoint {
  const source =
    config.baseUrl || config.url || process.env.TURSO_BASE_URL || process.env.TURSO_DATABASE_URL
  if (!source) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured' naming
    // where to get the value, instead of a TypeError from an undefined URL.
    throw configNotConfiguredError('TURSO_DATABASE_URL', 'database access')
  }
  const base = toHttpUrl(source)
  const authToken = config.authToken || process.env.TURSO_AUTH_TOKEN || undefined
  if (!authToken && !isLoopback(new URL(base).hostname)) {
    throw configNotConfiguredError('TURSO_AUTH_TOKEN', 'database access')
  }
  const timeoutMs = config.timeoutMs ?? TURSO_DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(
      `Turso timeoutMs must be a positive number of milliseconds (got ${timeoutMs}).`,
    )
  }
  return { pipelineUrl: `${base}${TURSO_PIPELINE_PATH}`, authToken, timeoutMs }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a non-null object.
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
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller through the raw text, so there is nothing to log.
    return undefined
  }
}

/**
 * Reads an optional string field.
 * @param record - The object to read.
 * @param key - The field name.
 * @returns The string, or `undefined` when absent or not a string.
 */
const optionalString = (record: Record<string, unknown>, key: string): string | undefined =>
  typeof record[key] === 'string' ? record[key] : undefined

/**
 * Narrows a parsed error body to the fields this client reads.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): TursoErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    message: optionalString(parsed, 'message'),
    code: optionalString(parsed, 'code'),
    error: optionalString(parsed, 'error'),
  }
}

/**
 * Validates a Hrana `Error`.
 * @param value - The value from the response.
 * @returns The error.
 */
const toHranaError = (value: unknown): HranaError => {
  if (!isRecord(value) || typeof value.message !== 'string') {
    throw new TursoProtocolError('an error result has no message')
  }
  return { message: value.message, code: optionalString(value, 'code') ?? null }
}

/**
 * Validates a Hrana `StmtResult`. Row values are validated as they are decoded.
 * @param value - The value from the response.
 * @returns The statement result.
 */
const toStmtResult = (value: unknown): HranaStmtResult => {
  if (!isRecord(value) || !Array.isArray(value.cols) || !Array.isArray(value.rows)) {
    throw new TursoProtocolError('a statement result has no cols/rows')
  }
  const cols: HranaCol[] = value.cols.map((col: unknown) => {
    if (!isRecord(col)) throw new TursoProtocolError('a column descriptor is not an object')
    return {
      name: optionalString(col, 'name') ?? null,
      decltype: optionalString(col, 'decltype') ?? null,
    }
  })
  const rows: HranaValue[][] = value.rows.map((row: unknown) => {
    if (!Array.isArray(row)) throw new TursoProtocolError('a row is not an array')
    return row
  })
  const affected = value.affected_row_count
  if (typeof affected !== 'number') {
    throw new TursoProtocolError('a statement result has no affected_row_count')
  }
  const rowid = value.last_insert_rowid
  if (rowid !== null && rowid !== undefined && typeof rowid !== 'string') {
    throw new TursoProtocolError('last_insert_rowid is not a string')
  }
  return { cols, rows, affected_row_count: affected, last_insert_rowid: rowid ?? null }
}

/**
 * Validates one pipeline result.
 * @param value - The value from the response.
 * @returns The stream result.
 */
const toStreamResult = (value: unknown): HranaStreamResult => {
  if (!isRecord(value)) throw new TursoProtocolError('a pipeline result is not an object')
  if (value.type === 'error') return { type: 'error', error: toHranaError(value.error) }
  if (value.type === 'ok' && isRecord(value.response)) {
    if (value.response.type === 'execute') {
      return {
        type: 'ok',
        response: { type: 'execute', result: toStmtResult(value.response.result) },
      }
    }
    if (value.response.type === 'close') return { type: 'ok', response: { type: 'close' } }
  }
  throw new TursoProtocolError(`unexpected pipeline result ${JSON.stringify(value).slice(0, 80)}`)
}

/**
 * Validates a pipeline response body against the request it answers: one
 * result per request, and each successful result of the request's own type.
 * @param parsed - The parsed body.
 * @param sent - The requests that were sent.
 * @param requestUrl - The URL the request was sent to (enforces no HTTPS→HTTP downgrade).
 * @returns The validated response.
 */
const toPipelineResponse = (
  parsed: unknown,
  sent: HranaPipelineRequest['requests'],
  requestUrl: string,
): HranaPipelineResponse => {
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
    throw new TursoProtocolError('the body is not a pipeline response (no results array)')
  }
  if (parsed.results.length !== sent.length) {
    throw new TursoProtocolError(
      `${parsed.results.length} results came back for ${sent.length} requests`,
    )
  }
  const results = parsed.results.map(toStreamResult)
  results.forEach((result, index) => {
    if (result.type === 'ok' && result.response.type !== sent[index].type) {
      throw new TursoProtocolError(
        `request ${index} (${sent[index].type}) got a ${result.response.type} response`,
      )
    }
  })
  const baton = parsed.baton ?? null
  if (baton !== null && typeof baton !== 'string') {
    throw new TursoProtocolError('the baton is not a string')
  }
  const rawBaseUrl = parsed.base_url ?? null
  let baseUrl: string | null = null
  if (rawBaseUrl !== null) {
    if (typeof rawBaseUrl !== 'string' || !URL.canParse(rawBaseUrl)) {
      throw new TursoProtocolError('base_url is not a valid absolute http(s) URL')
    }
    const parsedBase = new URL(rawBaseUrl)
    if (
      (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') ||
      !parsedBase.host ||
      parsedBase.username ||
      parsedBase.password
    ) {
      throw new TursoProtocolError('base_url is not a valid absolute http(s) URL')
    }
    if (requestUrl.startsWith('https://') && parsedBase.protocol !== 'https:') {
      throw new TursoProtocolError('base_url cannot downgrade an https stream to http')
    }
    baseUrl = `${parsedBase.origin}${parsedBase.pathname}`.replace(/\/+$/, '')
  }
  return { baton, base_url: baseUrl, results }
}

/**
 * Sends one pipeline request and returns the validated response.
 *
 * Every failure is reported with `trackBondFailure` before it is thrown:
 * `TursoNetworkError` when no response arrived (including the timeout),
 * `TursoApiError` for a non-2xx status, `TursoProtocolError` for a 2xx body that
 * is not a pipeline response. Per-statement SQL errors are NOT failures here —
 * they come back as `error` results for the caller to raise.
 *
 * @param endpoint - Where to send the request and with which token.
 * @param request - The baton and the stream requests.
 * @param operation - The operation name telemetry records (`query`, `begin`, …).
 * @param pipelineUrl - The stream's sticky pipeline URL, when the server gave one.
 * @returns The validated pipeline response.
 */
export async function executePipeline(
  endpoint: TursoEndpoint,
  request: HranaPipelineRequest,
  operation: string,
  pipelineUrl: string = endpoint.pipelineUrl,
): Promise<HranaPipelineResponse> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (endpoint.authToken) headers.Authorization = `Bearer ${endpoint.authToken}`

  let status: number
  let ok: boolean
  let text: string
  try {
    const response = await fetch(pipelineUrl, {
      method: 'POST',
      // A redirect would carry the bearer token to wherever it points.
      redirect: 'error',
      headers,
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(endpoint.timeoutMs),
    })
    status = response.status
    ok = response.ok
    text = await response.text()
  } catch (cause) {
    const name = cause instanceof Error ? cause.name : undefined
    reportTursoFailure(operation, 'TursoNetworkError', name)
    throw new TursoNetworkError(new URL(pipelineUrl).host, cause)
  }

  if (!ok) {
    const error = new TursoApiError(status, toErrorBody(parseJson(text)), text)
    reportTursoFailure(operation, `TursoHttp${status}`, error.code)
    throw error
  }

  try {
    return toPipelineResponse(parseJson(text), request.requests, pipelineUrl)
  } catch (error) {
    reportTursoFailure(operation, 'TursoProtocolError')
    throw error
  }
}
