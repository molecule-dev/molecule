/**
 * One read from the WooCommerce REST API: a Basic-authenticated `GET` that
 * refuses redirects, times out, retries a rate limit, and turns every other
 * failure into a reported {@link WooCommerceApiError}.
 *
 * @module
 */

import { resolveConfig } from './config.js'
import { failure, isRecord, WooCommerceApiError } from './errors.js'

/** How long one WooCommerce HTTP call may take before it is aborted, in milliseconds. */
export const WOOCOMMERCE_TIMEOUT_MS = 15_000

/** How many times a `429` / `503` answer is retried before it is thrown. */
export const WOOCOMMERCE_RETRIES = 2

/** The longest `Retry-After` wait honored; a longer one is thrown at once, in milliseconds. */
export const WOOCOMMERCE_MAX_RETRY_WAIT_MS = 10_000

/** The wait before a retry when the response names none, in milliseconds. */
const DEFAULT_RETRY_WAIT_MS = 1_000

/** A WooCommerce error code that means "no record has that id" (e.g. `woocommerce_rest_product_invalid_id`). */
const NOT_FOUND_CODE = /^woocommerce_rest_[a-z_]*invalid[a-z_]*$/

/** One read request. */
export interface WooCommerceRequest {
  /** The provider operation, for errors and telemetry (e.g. `'listProducts'`). */
  operation: string
  /** The path below the API root, built only from validated ids (e.g. `/products/12`). */
  path: string
  /** Query parameters. */
  params?: URLSearchParams
}

/** A successful answer. */
export interface WooCommerceResponse {
  /** The parsed JSON body. */
  data: unknown
  /** The response headers (`X-WP-Total`, `X-WP-TotalPages`, `Link`, …). */
  headers: Headers
}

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
    // Intentional: a non-JSON body (an HTML login, maintenance or firewall
    // page) is reported by the caller from the raw text.
    return undefined
  }
}

/**
 * Reads how long to wait before retrying a `429` / `503`.
 * @param header - The `Retry-After` header (seconds or an HTTP date).
 * @returns The wait in milliseconds, or `undefined` when it is longer than
 *   {@link WOOCOMMERCE_MAX_RETRY_WAIT_MS} (retrying sooner would fail again).
 */
const retryWaitMs = (header: string | null): number | undefined => {
  const value = header?.trim()
  if (!value) return DEFAULT_RETRY_WAIT_MS
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now()
  if (!Number.isFinite(ms)) return DEFAULT_RETRY_WAIT_MS
  return ms <= WOOCOMMERCE_MAX_RETRY_WAIT_MS ? Math.max(0, ms) : undefined
}

/**
 * Builds the message for a non-2xx answer, with the fix for the usual causes.
 * @param operation - The provider operation.
 * @param status - The HTTP status.
 * @param code - WordPress's error code, if any.
 * @param detail - WordPress's error message, if any.
 * @returns The message.
 */
const httpMessage = (
  operation: string,
  status: number,
  code: string | undefined,
  detail: string | undefined,
): string => {
  const head = `WooCommerce ${operation} failed (${status}${code ? ` ${code}` : ''})${detail ? `: ${detail}` : ''}`
  if (status === 401 || status === 403) {
    return (
      `${head} — check WOOCOMMERCE_CONSUMER_KEY / WOOCOMMERCE_CONSUMER_SECRET, that the key has Read ` +
      'permission and belongs to an Administrator or Shop manager, and that the web server passes the ' +
      'Authorization header to PHP'
    )
  }
  if (status === 404) {
    return `${head} — check WOOCOMMERCE_URL is the WordPress site address and WooCommerce is active`
  }
  return head
}

/**
 * Sends one request, retrying `429` / `503` answers.
 * @param request - The request.
 * @returns The response and its body text.
 * @throws {Error} A tagged config error when the configuration is missing or invalid.
 * @throws {WooCommerceApiError} When no response arrived, or a rate limit outlasted the retries.
 */
const send = async (request: WooCommerceRequest): Promise<{ response: Response; text: string }> => {
  const { operation } = request
  const config = resolveConfig()
  const query = request.params?.toString()
  const url = `${config.apiRoot}${request.path}${query ? `?${query}` : ''}`

  for (let attempt = 0; ; attempt += 1) {
    let response: Response
    let text: string
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: { Authorization: config.authorization, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(WOOCOMMERCE_TIMEOUT_MS),
      })
      text = await response.text()
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw failure(
        timedOut ? 'WooCommerceTimeout' : 'WooCommerceNetworkError',
        new WooCommerceApiError(
          timedOut
            ? `WooCommerce ${operation} timed out after ${WOOCOMMERCE_TIMEOUT_MS} ms`
            : `WooCommerce ${operation} failed before a response arrived (network failure, or a ` +
                'redirect — set WOOCOMMERCE_URL to the exact https:// site address WordPress uses, ' +
                'with or without www as it redirects to)',
          { operation, cause: error },
        ),
      )
    }

    if (response.status !== 429 && response.status !== 503) return { response, text }
    const wait =
      attempt < WOOCOMMERCE_RETRIES ? retryWaitMs(response.headers.get('retry-after')) : undefined
    if (wait === undefined) return { response, text }
    await new Promise((resolve) => setTimeout(resolve, wait))
  }
}

/**
 * Reads one resource or list, resolving `null` when WooCommerce answers
 * that no record has the id in the path.
 * @param request - The request.
 * @returns The parsed body and headers, or `null` for a missing record.
 * @throws {Error} A tagged config error when the configuration is missing or invalid.
 * @throws {WooCommerceApiError} When WooCommerce gave no usable answer.
 */
export const wooGetOrNull = async (
  request: WooCommerceRequest,
): Promise<WooCommerceResponse | null> => {
  const { operation } = request
  const { response, text } = await send(request)
  const parsed = parseJson(text)

  if (!response.ok) {
    const code = isRecord(parsed) && typeof parsed.code === 'string' ? parsed.code : undefined
    if (response.status === 404 && code && NOT_FOUND_CODE.test(code)) return null
    const detail =
      isRecord(parsed) && typeof parsed.message === 'string'
        ? parsed.message.slice(0, 300)
        : undefined
    throw failure(
      `WooCommerceHttp${response.status}`,
      new WooCommerceApiError(httpMessage(operation, response.status, code, detail), {
        operation,
        status: response.status,
        code,
        body: parsed ?? (text.slice(0, 500) || undefined),
      }),
    )
  }

  if (parsed === undefined) {
    throw failure(
      'WooCommerceInvalidResponse',
      new WooCommerceApiError(
        `WooCommerce ${operation} answered ${response.status} without a JSON body — check ` +
          'WOOCOMMERCE_URL is the WordPress site address and that no security, cache or maintenance ' +
          'plugin answers /wp-json requests with a page',
        { operation, status: response.status },
      ),
    )
  }
  return { data: parsed, headers: response.headers }
}

/**
 * Reads one resource or list.
 * @param request - The request.
 * @returns The parsed body and headers.
 * @throws {Error} A tagged config error when the configuration is missing or invalid.
 * @throws {WooCommerceApiError} When WooCommerce gave no usable answer, including a missing record.
 */
export const wooGet = async (request: WooCommerceRequest): Promise<WooCommerceResponse> => {
  const result = await wooGetOrNull(request)
  if (result) return result
  throw failure(
    'WooCommerceHttp404',
    new WooCommerceApiError(
      `WooCommerce ${request.operation} failed (404): the record was not found`,
      { operation: request.operation, status: 404 },
    ),
  )
}
