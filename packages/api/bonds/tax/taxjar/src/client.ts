/**
 * TaxJar HTTP client — a thin `fetch` wrapper around `POST /taxes` and
 * `GET /rates/{zip}` of the Sales Tax API v2.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'
import type { TaxCalculationResult, TaxRateResult } from '@molecule/api-tax'

import { TaxJarApiError } from './errors.js'
import { parseTaxJarRate, parseTaxJarTax } from './mapping.js'
import { failure, type TaxJarOperation } from './telemetry.js'
import type {
  TaxJarParseResult,
  TaxJarRateRequest,
  TaxJarRequestOptions,
  TaxJarTaxesRequest,
} from './types.js'
import { isRecord, resolveTimeout, toNonEmptyString } from './util.js'

/** TaxJar's production API base URL. */
export const TAXJAR_DEFAULT_BASE_URL = 'https://api.taxjar.com/v2'

/** TaxJar's sandbox API base URL, used when `TAXJAR_SANDBOX` is true. */
export const TAXJAR_SANDBOX_BASE_URL = 'https://api.sandbox.taxjar.com/v2'

/** How long one request may take before it is aborted, in milliseconds. */
export const TAXJAR_TIMEOUT_MS = 10_000

/** `TAXJAR_SANDBOX` values that select the sandbox (compared lowercase). */
const SANDBOX_ON = ['true', '1', 'yes', 'on']

/** `TAXJAR_SANDBOX` values that select production (compared lowercase). */
const SANDBOX_OFF = ['', 'false', '0', 'no', 'off']

/** A postal code safe to place in the URL path: letters, digits, inner spaces and hyphens. */
const PATH_SAFE_ZIP = /^[A-Za-z0-9](?:[A-Za-z0-9 -]{0,10}[A-Za-z0-9])?$/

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
 * Reads TaxJar's error fields from an error body (`{ error, detail, status }`).
 * @param parsed - The parsed response body.
 * @returns The title and detail, each `undefined` when absent.
 */
const errorFields = (parsed: unknown): { title?: string; detail?: string } => {
  if (!isRecord(parsed)) return {}
  const title = toNonEmptyString(parsed.error)?.slice(0, 200)
  const detail = toNonEmptyString(parsed.detail)?.slice(0, 500)
  return {
    ...(title === undefined ? {} : { title }),
    ...(detail === undefined ? {} : { detail }),
  }
}

/**
 * Reads `TAXJAR_API_KEY` (on each call, so a secret resolved into
 * `process.env` after import is used), trimmed of the stray whitespace or
 * newline a secret file often carries.
 *
 * @returns The API token.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`)
 *   naming `TAXJAR_API_KEY` when it is not set.
 */
export const requireTaxJarApiKey = (): string => {
  const apiKey = process.env.TAXJAR_API_KEY?.trim()
  if (!apiKey) throw configNotConfiguredError('TAXJAR_API_KEY', 'Sales tax calculation')
  return apiKey
}

/**
 * Resolves the API base URL from the environment on each call:
 * `TAXJAR_BASE_URL` when set (trailing slashes trimmed), otherwise the sandbox
 * when `TAXJAR_SANDBOX` is true, otherwise production.
 *
 * @returns The base URL without a trailing slash.
 * @throws {Error} When `TAXJAR_BASE_URL` is not a plain http(s) URL, or
 *   `TAXJAR_SANDBOX` is not a recognizable true / false value.
 */
export const resolveTaxJarBaseUrl = (): string => {
  const override = process.env.TAXJAR_BASE_URL?.trim().replace(/\/+$/, '')
  if (override) {
    let url: URL | undefined
    try {
      url = new URL(override)
    } catch (_error) {
      // Intentional: reported below as the configuration error it is.
      url = undefined
    }
    if (
      url === undefined ||
      (url.protocol !== 'https:' && url.protocol !== 'http:') ||
      url.search !== '' ||
      url.hash !== '' ||
      url.username !== '' ||
      url.password !== ''
    ) {
      throw new Error(
        'TAXJAR_BASE_URL must be an http(s) URL with no query, fragment or credentials ' +
          `(e.g. ${TAXJAR_DEFAULT_BASE_URL}); unset it to use TaxJar directly.`,
      )
    }
    return override
  }

  const sandbox = (process.env.TAXJAR_SANDBOX ?? '').trim().toLowerCase()
  if (SANDBOX_ON.includes(sandbox)) return TAXJAR_SANDBOX_BASE_URL
  if (SANDBOX_OFF.includes(sandbox)) return TAXJAR_DEFAULT_BASE_URL
  throw new Error(
    `TAXJAR_SANDBOX must be true or false (also 1 / 0, yes / no, on / off), got ${JSON.stringify(process.env.TAXJAR_SANDBOX)}; ` +
      'unset it to use production.',
  )
}

/**
 * Sends one authenticated request to TaxJar and maps the JSON it answered.
 * @param operation - The provider operation (for telemetry).
 * @param path - The path after the base URL, starting with `/`.
 * @param init - The method, and the JSON body for a POST.
 * @param init.method - The HTTP method.
 * @param init.body - The serialized JSON body, for a POST.
 * @param timeoutMs - How long the request may take.
 * @param parse - Maps the JSON object to the result, or says what is wrong with it.
 * @returns The mapped result.
 * @throws {Error} A tagged config-missing error when `TAXJAR_API_KEY` is not set,
 *   or a configuration error for a malformed `TAXJAR_BASE_URL` / `TAXJAR_SANDBOX`.
 * @throws {TaxJarApiError} When TaxJar gave no usable answer.
 */
const request = async <T>(
  operation: TaxJarOperation,
  path: string,
  init: { method: 'GET' | 'POST'; body?: string },
  timeoutMs: number,
  parse: (body: Record<string, unknown>) => TaxJarParseResult<T>,
): Promise<T> => {
  const apiKey = requireTaxJarApiKey()
  const url = `${resolveTaxJarBaseUrl()}${path}`

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: init.method,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${apiKey}`,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    text = await response.text()
  } catch (error) {
    const timedOut = isRecord(error) && error.name === 'TimeoutError'
    throw failure(
      operation,
      timedOut ? 'TaxJarTimeout' : 'TaxJarNetworkError',
      new TaxJarApiError(
        timedOut
          ? `TaxJar request timed out after ${timeoutMs} ms`
          : 'TaxJar request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const { title, detail } = errorFields(parsed)
    const reason = [title, detail].filter(Boolean).join(': ')
    throw failure(
      operation,
      `TaxJarHttp${response.status}`,
      new TaxJarApiError(`TaxJar API error ${response.status}${reason ? ` (${reason})` : ''}`, {
        status: response.status,
        title,
        detail,
        body,
      }),
    )
  }

  const mapped = isRecord(parsed)
    ? parse(parsed)
    : { ok: false as const, problem: 'the body is not a JSON object' }
  if (!mapped.ok) {
    throw failure(
      operation,
      'TaxJarInvalidResponse',
      new TaxJarApiError(`TaxJar returned an unusable answer: ${mapped.problem}`, {
        status: response.status,
        body,
      }),
    )
  }
  return mapped.value
}

/**
 * Calculates the tax for an order (`POST /taxes`).
 *
 * @param body - The TaxJar request body (build it with `toTaxJarTaxesRequest()`).
 * @param options - Request options.
 * @returns The tax to collect, mapped to the core result (see `parseTaxJarTax()`).
 * @throws {Error} A tagged config-missing error when `TAXJAR_API_KEY` is not set.
 * @throws {TaxJarApiError} When TaxJar gave no usable answer.
 */
export async function fetchTaxJarTax(
  body: TaxJarTaxesRequest,
  options: TaxJarRequestOptions = {},
): Promise<TaxCalculationResult> {
  return request(
    'calculateTax',
    '/taxes',
    { method: 'POST', body: JSON.stringify(body) },
    resolveTimeout(options.timeoutMs, TAXJAR_TIMEOUT_MS),
    parseTaxJarTax,
  )
}

/**
 * Looks up the sales tax rate for a postal code (`GET /rates/{zip}`).
 *
 * The postal code is checked HERE, where it enters the URL path, so no
 * caller can smuggle a path (`../taxes`) or query (`90404?x=…`) into the
 * request; it is then percent-encoded.
 *
 * @param rateRequest - The postal code and query (build it with `toTaxJarRateRequest()`).
 * @param options - Request options.
 * @returns The rate, mapped to the core result (see `parseTaxJarRate()`).
 * @throws {TypeError} When the postal code is not letters, digits, inner spaces and hyphens.
 * @throws {Error} A tagged config-missing error when `TAXJAR_API_KEY` is not set.
 * @throws {TaxJarApiError} When TaxJar gave no usable answer (404 for an unknown postal code).
 */
export async function fetchTaxJarRate(
  rateRequest: TaxJarRateRequest,
  options: TaxJarRequestOptions = {},
): Promise<TaxRateResult> {
  if (typeof rateRequest.zip !== 'string' || !PATH_SAFE_ZIP.test(rateRequest.zip)) {
    throw new TypeError(
      'TaxJar rate lookups take one postal code of letters, digits, inner spaces and hyphens ' +
        `(e.g. '90404' or 'V5K 0A1'), got ${JSON.stringify(rateRequest.zip)}`,
    )
  }
  const query = new URLSearchParams({ country: rateRequest.country })
  if (rateRequest.state !== undefined) query.set('state', rateRequest.state)
  if (rateRequest.city !== undefined) query.set('city', rateRequest.city)
  return request(
    'getRate',
    `/rates/${encodeURIComponent(rateRequest.zip)}?${query.toString()}`,
    { method: 'GET' },
    resolveTimeout(options.timeoutMs, TAXJAR_TIMEOUT_MS),
    (body) => parseTaxJarRate(body, rateRequest),
  )
}
