/**
 * One HTTP exchange with Shopify: a `fetch` that refuses redirects, times
 * out, and turns a missing response into a reported {@link ShopifyApiError}.
 *
 * @module
 */

import { failure, ShopifyApiError } from './errors.js'

/** How long one Shopify HTTP call may take before it is aborted, in milliseconds. */
export const SHOPIFY_TIMEOUT_MS = 15_000

/** A response and its full text. */
export interface ShopifyHttpResult {
  /** The response (its body already consumed into `text`). */
  response: Response
  /** The response body as text. */
  text: string
}

/**
 * Sends one request. Redirects are refused (`redirect: 'error'`) so the
 * access token or client secret is never replayed to another host.
 * @param operation - The provider operation, for errors and telemetry.
 * @param label - What is being called, for the message (e.g. `'GraphQL'`).
 * @param url - The absolute URL.
 * @param init - Method, headers and body.
 * @returns The response and its text.
 * @throws {ShopifyApiError} When no response arrived (network failure, refused redirect, timeout).
 */
export const send = async (
  operation: string,
  label: string,
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string },
): Promise<ShopifyHttpResult> => {
  try {
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(SHOPIFY_TIMEOUT_MS),
    })
    return { response, text: await response.text() }
  } catch (error) {
    const timedOut =
      typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'TimeoutError'
    throw failure(
      timedOut ? 'ShopifyTimeout' : 'ShopifyNetworkError',
      new ShopifyApiError(
        timedOut
          ? `Shopify ${label} request for ${operation} timed out after ${SHOPIFY_TIMEOUT_MS} ms`
          : `Shopify ${label} request for ${operation} failed before a response arrived ` +
              '(network failure, or a redirect — check SHOPIFY_STORE_DOMAIN is the myshopify.com hostname)',
        { operation, cause: error },
      ),
    )
  }
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
export const parseJson = (text: string): unknown => {
  if (!text) return undefined
  try {
    return JSON.parse(text)
  } catch (_error) {
    // Intentional: a non-JSON body (an HTML gateway page, plain text) is
    // reported by the caller from the raw text, so there is nothing to log here.
    return undefined
  }
}
