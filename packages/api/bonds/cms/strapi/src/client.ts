/**
 * Strapi HTTP client — a thin `fetch` wrapper around the Content API and the
 * upload plugin's files endpoint.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { resolveStrapiRequestConfig } from './config.js'
import type {
  StrapiContentResponse,
  StrapiFilesResponse,
  StrapiRequestConfig,
  StrapiRequestContext,
} from './types.js'

/** How long one request may take before it is aborted, in milliseconds. */
export const STRAPI_TIMEOUT_MS = 10_000

/**
 * Strapi gave no usable answer: a non-2xx response, a network failure or
 * timeout, a body the bond cannot read, or an answer that shows the bond is
 * set up for the wrong server (the other Strapi version, a missing slug
 * attribute).
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Strapi's error name when the body carried one (e.g. `UnauthorizedError`,
 * `ForbiddenError`, `NotFoundError`, `ValidationError`) or the bond's own
 * reason (`VersionMismatch`, `SlugFieldMissing`), and `body` is the parsed
 * response body. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * Strapi's status describes OUR request to Strapi (a 401 is a bad token, a 404
 * a wrong content type or URL), not the caller's request to the app, so the API
 * middleware must fall through to its generic 500.
 */
export class StrapiApiError extends Error {
  /** HTTP status of the Strapi response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Strapi's error name from the body, or the bond's own reason, when known. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a request that produced no usable answer.
   * @param message - What went wrong.
   * @param details - The response status, error name, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Strapi's error name or the bond's reason, if known.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'StrapiApiError'
    this.status = details.status
    this.code = details.code
    this.body = details.body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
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
 * Reads Strapi's error name and message from an error body
 * (`{ data: null, error: { status, name, message, details } }`).
 * @param parsed - The parsed response body.
 * @returns The error name and message, when present.
 */
const errorOf = (parsed: unknown): { code?: string; message?: string } => {
  const error = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined
  if (!error) return {}
  return {
    ...(typeof error.name === 'string' && error.name ? { code: error.name } : {}),
    ...(typeof error.message === 'string' && error.message ? { message: error.message } : {}),
  }
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never a token or query values.
 * @param operation - The `CmsProvider` operation that failed.
 * @param name - The failure class (e.g. `StrapiHttp401`, `StrapiTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const strapiFailure = (
  operation: string,
  name: string,
  error: StrapiApiError,
): StrapiApiError => {
  trackBondFailure({
    bond: 'cms-strapi',
    operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Sends one GET request and returns its parsed 2xx body.
 * @param path - The path under the API base, starting with `/`.
 * @param query - The query parameters.
 * @param context - Whether to read drafts, and the operation for telemetry.
 * @returns The parsed body, its raw start for errors, and the request configuration.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {StrapiApiError} When Strapi gave no 2xx answer.
 */
const request = async (
  path: string,
  query: URLSearchParams,
  context: StrapiRequestContext,
): Promise<{ parsed: unknown; body: unknown; status: number; config: StrapiRequestConfig }> => {
  const config = resolveStrapiRequestConfig(context.preview)

  let response: Response
  let text: string
  try {
    response = await fetch(`${config.apiUrl}${path}?${query.toString()}`, {
      method: 'GET',
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
      },
      signal: AbortSignal.timeout(STRAPI_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw strapiFailure(
      context.operation,
      timedOut ? 'StrapiTimeout' : 'StrapiNetworkError',
      new StrapiApiError(
        timedOut
          ? `Strapi request timed out after ${STRAPI_TIMEOUT_MS} ms`
          : 'Strapi request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const { code, message } = errorOf(parsed)
    const suffix = `${code ? ` (${code})` : ''}${message ? `: ${message.slice(0, 300)}` : ''}`
    const hint =
      response.status === 404
        ? ' — check the content type (its plural API ID, e.g. articles) and STRAPI_URL / STRAPI_BASE_URL'
        : response.status === 401 || response.status === 403
          ? ' — check STRAPI_API_TOKEN and the permissions of its token type or the Public role'
          : ''
    throw strapiFailure(
      context.operation,
      `StrapiHttp${response.status}`,
      new StrapiApiError(`Strapi API error ${response.status}${suffix}${hint}`, {
        status: response.status,
        code,
        body,
      }),
    )
  }

  return { parsed, body, status: response.status, config }
}

/**
 * Reads one Content API endpoint (`/api/<content type>`).
 *
 * The environment is read INSIDE the call (see `resolveStrapiRequestConfig`).
 * The token travels in the `Authorization` header, never the URL. Every query
 * value is URL-encoded; the content type must already be a validated API ID.
 *
 * @param contentType - The validated plural (or single type's singular) API ID.
 * @param query - The query parameters.
 * @param context - Whether to read drafts, and the operation for telemetry.
 * @returns The response's `data` and `meta`, and the server URL for media.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {StrapiApiError} When Strapi gave no answer (non-2xx — including a
 *   404 for an unknown content type — network failure, timeout, or a body
 *   that is not a Content API response).
 */
export async function strapiContent(
  contentType: string,
  query: URLSearchParams,
  context: StrapiRequestContext,
): Promise<StrapiContentResponse> {
  const { parsed, body, status, config } = await request(`/${contentType}`, query, context)
  const data = isRecord(parsed) ? parsed.data : undefined
  if (!isRecord(parsed) || !(Array.isArray(data) || isRecord(data) || data === null)) {
    throw strapiFailure(
      context.operation,
      'StrapiInvalidResponse',
      new StrapiApiError(
        'Strapi returned a body that is not a Content API response ({ data, meta })',
        { status, body },
      ),
    )
  }
  return { data, meta: isRecord(parsed.meta) ? parsed.meta : {}, serverUrl: config.serverUrl }
}

/**
 * Reads the upload plugin's files list (`/api/upload/files`).
 * @param query - The query parameters.
 * @param context - The operation for telemetry (files are never drafts).
 * @returns The files and the server URL for their relative URLs.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {StrapiApiError} When Strapi gave no answer, or a body that is not a list.
 */
export async function strapiFiles(
  query: URLSearchParams,
  context: StrapiRequestContext,
): Promise<StrapiFilesResponse> {
  const { parsed, body, status, config } = await request('/upload/files', query, context)
  // The upload plugin answers with a bare array; accept a { data: [...] } wrapper too.
  const files = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : undefined
  if (!files) {
    throw strapiFailure(
      context.operation,
      'StrapiInvalidResponse',
      new StrapiApiError('Strapi returned a body that is not a list of upload files', {
        status,
        body,
      }),
    )
  }
  return { files, serverUrl: config.serverUrl }
}
