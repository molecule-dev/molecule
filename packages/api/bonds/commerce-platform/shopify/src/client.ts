/**
 * Shopify Admin GraphQL client — a thin `fetch` wrapper that sends a fixed
 * query document with STRICT variables and checks every failure channel
 * (HTTP status, GraphQL `errors`, `userErrors`).
 *
 * @module
 */

import { invalidateAccessToken, resolveAccessToken } from './auth.js'
import { resolveEndpoints } from './config.js'
import type { ShopifyGraphqlErrorDetail, ShopifyUserErrorDetail } from './errors.js'
import { failure, invalidResponse, isRecord, ShopifyApiError } from './errors.js'
import { parseJson, send } from './http.js'

/** How many times a rate-limited (THROTTLED / 429) query is retried before it fails. */
export const SHOPIFY_THROTTLE_RETRIES = 2

/** The longest wait before one throttle retry, in milliseconds. */
export const SHOPIFY_MAX_THROTTLE_WAIT_MS = 10_000

/** The shortest wait before one throttle retry — Shopify's recommended backoff. */
const MIN_THROTTLE_WAIT_MS = 1_000

/** One GraphQL call. */
export interface ShopifyGraphqlRequest {
  /** The provider operation making the call, for errors and telemetry. */
  operation: string
  /**
   * The GraphQL document — a CONSTANT. Every caller-supplied value goes in
   * `variables`, never into this string.
   */
  query: string
  /** The query's variables; `undefined` values are sent as absent. */
  variables?: Record<string, unknown>
}

/**
 * Waits the given time.
 * @param ms - Milliseconds to wait.
 * @returns A promise that resolves after the wait.
 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * Clamps a throttle wait to the allowed range.
 * @param ms - The computed wait (may be `NaN`).
 * @returns The wait to use.
 */
const clampWait = (ms: number): number =>
  Number.isFinite(ms)
    ? Math.min(SHOPIFY_MAX_THROTTLE_WAIT_MS, Math.max(MIN_THROTTLE_WAIT_MS, Math.ceil(ms)))
    : MIN_THROTTLE_WAIT_MS

/**
 * How long to wait after a THROTTLED GraphQL answer: until the bucket holds
 * the query's requested cost again, from the response's `extensions.cost`.
 * @param body - The parsed response body.
 * @returns The wait in milliseconds.
 */
const graphqlThrottleWait = (body: Record<string, unknown>): number => {
  const cost = isRecord(body.extensions) ? body.extensions.cost : undefined
  if (!isRecord(cost) || !isRecord(cost.throttleStatus)) return MIN_THROTTLE_WAIT_MS
  const requested = Number(cost.requestedQueryCost)
  const available = Number(cost.throttleStatus.currentlyAvailable)
  const restoreRate = Number(cost.throttleStatus.restoreRate)
  if (!(restoreRate > 0)) return MIN_THROTTLE_WAIT_MS
  return clampWait(((requested - available) / restoreRate) * 1000)
}

/**
 * How long to wait after an HTTP 429, from its `Retry-After` seconds.
 * @param response - The 429 response.
 * @returns The wait in milliseconds.
 */
const retryAfterWait = (response: Response): number => {
  const header = response.headers.get('retry-after')
  return header === null ? MIN_THROTTLE_WAIT_MS : clampWait(Number(header) * 1000)
}

/**
 * Normalizes a body's `errors` member: an array of GraphQL errors, or the
 * plain string Shopify sends with some HTTP errors.
 * @param errors - The raw `errors` value.
 * @returns The entries (empty when there are none).
 */
const graphqlErrorsOf = (errors: unknown): ShopifyGraphqlErrorDetail[] => {
  if (errors === undefined || errors === null) return []
  if (typeof errors === 'string') return errors ? [{ message: errors }] : []
  const list = Array.isArray(errors) ? errors : [errors]
  return list.map((entry): ShopifyGraphqlErrorDetail => {
    if (!isRecord(entry)) return { message: String(entry) }
    const code = isRecord(entry.extensions) ? entry.extensions.code : undefined
    const path = Array.isArray(entry.path)
      ? entry.path.filter(
          (part): part is string | number => typeof part === 'string' || typeof part === 'number',
        )
      : undefined
    return {
      message: typeof entry.message === 'string' ? entry.message : 'Unknown GraphQL error',
      ...(typeof code === 'string' && code ? { code } : {}),
      ...(path ? { path } : {}),
    }
  })
}

/**
 * Collects the `userErrors` of every top-level payload in `data` (mutation
 * payloads report rejected input there with a 200 status).
 * @param data - The response's `data` object.
 * @returns The entries (empty when there are none).
 */
const userErrorsOf = (data: Record<string, unknown>): ShopifyUserErrorDetail[] =>
  Object.values(data).flatMap((payload): ShopifyUserErrorDetail[] => {
    if (!isRecord(payload) || !Array.isArray(payload.userErrors)) return []
    return payload.userErrors.map((entry): ShopifyUserErrorDetail => {
      if (!isRecord(entry)) return { message: String(entry) }
      const field = Array.isArray(entry.field)
        ? entry.field.filter((part): part is string => typeof part === 'string')
        : undefined
      return {
        message: typeof entry.message === 'string' ? entry.message : 'Unknown user error',
        ...(field ? { field } : {}),
        ...(typeof entry.code === 'string' && entry.code ? { code: entry.code } : {}),
      }
    })
  })

/**
 * The first error message, trimmed for an error message.
 * @param errors - The error entries.
 * @returns `': <message>'`, or `''` when there is none.
 */
const firstMessage = (errors: { message: string }[]): string =>
  errors[0]?.message ? `: ${errors[0].message.slice(0, 300)}` : ''

/**
 * Builds (and reports) the error for a rate limit that outlasted the retries.
 * @param operation - The provider operation.
 * @param status - The HTTP status (200 for a GraphQL THROTTLED error, or 429).
 * @param requestId - Shopify's request id.
 * @param errors - The GraphQL errors, when the limit came as one.
 * @returns The error to throw.
 */
const throttled = (
  operation: string,
  status: number,
  requestId: string | undefined,
  errors: ShopifyGraphqlErrorDetail[] = [],
): ShopifyApiError =>
  failure(
    'ShopifyThrottled',
    new ShopifyApiError(
      `Shopify rate limit hit during ${operation} and still in effect after ` +
        `${SHOPIFY_THROTTLE_RETRIES} retries — slow down and retry later`,
      { operation, status, code: 'THROTTLED', requestId, errors },
    ),
  )

/**
 * Runs one GraphQL query against the Admin API.
 *
 * The environment is read INSIDE the call — never at import time. The
 * document is sent unchanged and every value travels as a GraphQL variable,
 * so caller input is never parsed as GraphQL. Redirects are refused so the
 * token is never replayed to another host.
 *
 * A rate limit (a `THROTTLED` GraphQL error or an HTTP 429) is retried up to
 * {@link SHOPIFY_THROTTLE_RETRIES} times after the wait Shopify's throttle
 * status implies (1–10 s). A fetched (client credentials) token that Shopify
 * rejects with 401 is replaced once. Both retries are safe for any document:
 * Shopify rejects a throttled or unauthenticated request before running it.
 *
 * @param request - The operation, document and variables.
 * @returns The response's `data` object.
 * @throws {Error} A tagged config error when the store or credentials are missing or invalid.
 * @throws {ShopifyApiError} For a non-2xx response, a GraphQL `errors` or `userErrors` entry,
 *   a persistent rate limit, a network failure, a timeout, or an unreadable body.
 */
export async function shopifyGraphql(
  request: ShopifyGraphqlRequest,
): Promise<Record<string, unknown>> {
  const { operation } = request
  const endpoints = resolveEndpoints()
  const body = JSON.stringify({ query: request.query, variables: request.variables ?? {} })
  let throttleRetries = 0
  let tokenRefreshed = false

  for (;;) {
    const auth = await resolveAccessToken(endpoints, operation)
    const { response, text } = await send(operation, 'GraphQL', endpoints.graphqlUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Shopify-Access-Token': auth.token,
      },
      body,
    })
    const parsed = parseJson(text)
    const requestId = response.headers.get('x-request-id') ?? undefined

    if (response.status === 401 && auth.source === 'client-credentials' && !tokenRefreshed) {
      invalidateAccessToken(auth.token)
      tokenRefreshed = true
      continue
    }
    if (response.status === 429) {
      if (throttleRetries >= SHOPIFY_THROTTLE_RETRIES) {
        throw throttled(
          operation,
          429,
          requestId,
          graphqlErrorsOf(isRecord(parsed) ? parsed.errors : undefined),
        )
      }
      throttleRetries += 1
      await sleep(retryAfterWait(response))
      continue
    }
    if (!response.ok) {
      const errors = graphqlErrorsOf(isRecord(parsed) ? parsed.errors : undefined)
      throw failure(
        `ShopifyHttp${response.status}`,
        new ShopifyApiError(
          `Shopify API error ${response.status} during ${operation}${firstMessage(errors)}`,
          {
            operation,
            status: response.status,
            ...(errors[0]?.code ? { code: errors[0].code } : {}),
            requestId,
            errors,
            body: parsed ?? (text.slice(0, 500) || undefined),
          },
        ),
      )
    }
    if (!isRecord(parsed)) throw invalidResponse(operation, 'the body is not a JSON object')

    const errors = graphqlErrorsOf(parsed.errors)
    if (errors.length > 0) {
      if (errors.some((error) => error.code === 'THROTTLED')) {
        if (throttleRetries >= SHOPIFY_THROTTLE_RETRIES) {
          throw throttled(operation, response.status, requestId, errors)
        }
        throttleRetries += 1
        await sleep(graphqlThrottleWait(parsed))
        continue
      }
      const code = errors.find((error) => error.code)?.code
      throw failure(
        'ShopifyGraphqlError',
        new ShopifyApiError(
          `Shopify GraphQL error${code ? ` (${code})` : ''} during ${operation}${firstMessage(errors)}`,
          { operation, status: response.status, code, requestId, errors },
        ),
      )
    }

    const data = parsed.data
    if (!isRecord(data)) throw invalidResponse(operation, 'data is missing')
    const userErrors = userErrorsOf(data)
    if (userErrors.length > 0) {
      throw failure(
        'ShopifyUserErrors',
        new ShopifyApiError(
          `Shopify rejected the input of ${operation}${firstMessage(userErrors)}`,
          { operation, status: response.status, code: 'USER_ERRORS', requestId, userErrors },
        ),
      )
    }
    return data
  }
}
