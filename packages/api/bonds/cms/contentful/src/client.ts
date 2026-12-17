/**
 * Contentful HTTP client — a thin `fetch` wrapper around the Content
 * Delivery / Preview API collection endpoints.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly.
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { resolveContentfulRequestConfig } from './config.js'
import type { ContentfulCollection, ContentfulRequestContext } from './types.js'

/** How long one request may take before it is aborted, in milliseconds. */
export const CONTENTFUL_TIMEOUT_MS = 10_000

/**
 * Contentful gave no answer: a non-2xx response, a network failure or
 * timeout, or a body that is not a collection.
 *
 * `status` is the HTTP status (`undefined` when no response arrived), `code`
 * is Contentful's error ID when the body carried one (e.g.
 * `AccessTokenInvalid`, `NotFound`, `InvalidQuery`, `RateLimitExceeded`), and
 * `body` is the parsed response body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Contentful's status describes OUR request to
 * Contentful (a 401 is a bad token), not the caller's request to the app, so
 * the API middleware must fall through to its generic 500.
 */
export class ContentfulApiError extends Error {
  /** HTTP status of the Contentful response; `undefined` when none arrived. */
  readonly status: number | undefined
  /** Contentful's error ID from the body, when present. */
  readonly code: string | undefined
  /** The parsed response body (or the start of a non-JSON one), when a response arrived. */
  readonly body: unknown

  /**
   * Builds the error for a request that produced no answer.
   * @param message - What went wrong.
   * @param details - The response status, error ID, body, and underlying cause.
   * @param details.status - HTTP status of the response, if one arrived.
   * @param details.code - Contentful's error ID, if the body carried one.
   * @param details.body - The parsed response body, if one arrived.
   * @param details.cause - The underlying error (a network failure or timeout).
   */
  constructor(
    message: string,
    details: { status?: number; code?: string; body?: unknown; cause?: unknown } = {},
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'ContentfulApiError'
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
 * Reads Contentful's error ID and message from an error body
 * (`{ sys: { type: 'Error', id }, message, requestId }`).
 * @param parsed - The parsed response body.
 * @returns The error ID and message, when present.
 */
const errorOf = (parsed: unknown): { code?: string; message?: string } => {
  if (!isRecord(parsed)) return {}
  const id = isRecord(parsed.sys) ? parsed.sys.id : undefined
  return {
    ...(typeof id === 'string' ? { code: id } : {}),
    ...(typeof parsed.message === 'string' ? { message: parsed.message } : {}),
  }
}

/**
 * Reports a failure to bond telemetry and hands the error back to be thrown.
 * Only class-stable facts are reported — never a token or query values.
 * @param operation - The `CmsProvider` operation that failed.
 * @param name - The failure class (e.g. `ContentfulHttp401`, `ContentfulTimeout`).
 * @param error - The error about to be thrown.
 * @returns The same error.
 */
export const contentfulFailure = (
  operation: string,
  name: string,
  error: ContentfulApiError,
): ContentfulApiError => {
  trackBondFailure({
    bond: 'cms-contentful',
    operation,
    error: { name },
    ...(error.code ? { detail: error.code } : {}),
  })
  return error
}

/**
 * Fetches one page of a collection (`/entries` or `/assets`).
 *
 * The environment is read INSIDE the call (see
 * `resolveContentfulRequestConfig`). The token travels in the
 * `Authorization` header, never the URL. Every query value is URL-encoded.
 *
 * @param path - The collection path.
 * @param query - The collection query parameters.
 * @param context - Whether to read drafts, and the operation for telemetry.
 * @returns The collection.
 * @throws {Error} A tagged config error when a setting is missing or malformed.
 * @throws {ContentfulApiError} When Contentful gave no answer (non-2xx —
 *   including a 404 for a wrong space or environment — network failure,
 *   timeout, or a body that is not a collection).
 */
export async function contentfulCollection(
  path: '/entries' | '/assets',
  query: URLSearchParams,
  context: ContentfulRequestContext,
): Promise<ContentfulCollection> {
  const config = resolveContentfulRequestConfig(context.preview)

  let response: Response
  let text: string
  try {
    response = await fetch(`${config.environmentUrl}${path}?${query.toString()}`, {
      method: 'GET',
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(CONTENTFUL_TIMEOUT_MS),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw contentfulFailure(
      context.operation,
      timedOut ? 'ContentfulTimeout' : 'ContentfulNetworkError',
      new ContentfulApiError(
        timedOut
          ? `Contentful request timed out after ${CONTENTFUL_TIMEOUT_MS} ms`
          : 'Contentful request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const { code, message } = errorOf(parsed)
    const suffix = `${code ? ` (${code})` : ''}${message ? `: ${message.slice(0, 300)}` : ''}`
    throw contentfulFailure(
      context.operation,
      `ContentfulHttp${response.status}`,
      new ContentfulApiError(`Contentful API error ${response.status}${suffix}`, {
        status: response.status,
        code,
        body,
      }),
    )
  }

  if (!isRecord(parsed) || !Array.isArray(parsed.items) || typeof parsed.total !== 'number') {
    throw contentfulFailure(
      context.operation,
      'ContentfulInvalidResponse',
      new ContentfulApiError('Contentful returned a body that is not a collection', {
        status: response.status,
        body,
      }),
    )
  }

  const includes = isRecord(parsed.includes) ? parsed.includes : undefined
  return {
    items: parsed.items,
    total: parsed.total,
    ...(includes
      ? {
          includes: {
            ...(Array.isArray(includes.Asset) ? { Asset: includes.Asset } : {}),
            ...(Array.isArray(includes.Entry) ? { Entry: includes.Entry } : {}),
          },
        }
      : {}),
  }
}
