/**
 * AvaTax HTTP client — a thin `fetch` wrapper around `POST /transactions/create`
 * and `GET /taxrates/bypostalcode` of the AvaTax REST API v2.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { configNotConfiguredError } from '@molecule/api-secrets'
import type { TaxCalculationResult, TaxRateResult } from '@molecule/api-tax'

import { AvalaraApiError } from './errors.js'
import { parseAvalaraRate, parseAvalaraTransaction } from './mapping.js'
import { type AvalaraOperation, failure } from './telemetry.js'
import type {
  AvalaraParseResult,
  AvalaraRateRequest,
  AvalaraRequestOptions,
  AvalaraTransactionRequest,
} from './types.js'
import { isRecord, resolveTimeout, toNonEmptyString } from './util.js'

/** AvaTax's production API base URL. */
export const AVALARA_DEFAULT_BASE_URL = 'https://rest.avatax.com/api/v2'

/** AvaTax's sandbox API base URL, used when `AVALARA_SANDBOX` is true. */
export const AVALARA_SANDBOX_BASE_URL = 'https://sandbox-rest.avatax.com/api/v2'

/** How long one request may take before it is aborted, in milliseconds. */
export const AVALARA_TIMEOUT_MS = 10_000

/** This bond's version, as reported in the `X-Avalara-Client` header. */
export const AVALARA_BOND_VERSION = '1.0.0'

/**
 * The `X-Avalara-Client` header AvaTax requires of every integration:
 * `AppName; AppVersion; AdapterName; AdapterVersion`.
 */
export const AVALARA_CLIENT_HEADER = `molecule.dev; ${AVALARA_BOND_VERSION}; @molecule/api-tax-avalara; ${AVALARA_BOND_VERSION}`

/** Longest company code AvaTax accepts. */
const MAX_COMPANY_CODE_LENGTH = 25

/** `AVALARA_SANDBOX` values that select the sandbox (compared lowercase). */
const SANDBOX_ON = ['true', '1', 'yes', 'on']

/** `AVALARA_SANDBOX` values that select production (compared lowercase). */
const SANDBOX_OFF = ['', 'false', '0', 'no', 'off']

/** An AvaTax account ID: digits only. */
const ACCOUNT_ID = /^\d+$/

/** A five-digit US ZIP code, as the rate lookup takes it. */
const FIVE_DIGIT_ZIP = /^\d{5}$/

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
 * Reads AvaTax's error fields from an error body
 * (`{ error: { code, message, details: [{ description }] } }`).
 * @param parsed - The parsed response body.
 * @returns The error code and explanation, each `undefined` when absent.
 */
const errorFields = (parsed: unknown): { code?: string; detail?: string } => {
  if (!isRecord(parsed) || !isRecord(parsed.error)) return {}
  const { error } = parsed
  const code = toNonEmptyString(error.code)?.slice(0, 100)
  const message = toNonEmptyString(error.message)
  const first = Array.isArray(error.details) ? error.details.find(isRecord) : undefined
  const description = first === undefined ? undefined : toNonEmptyString(first.description)
  const detail = [message, description === message ? undefined : description]
    .filter((part): part is string => part !== undefined)
    .join(' — ')
    .slice(0, 500)
  return {
    ...(code === undefined ? {} : { code }),
    ...(detail === '' ? {} : { detail }),
  }
}

/**
 * Builds the HTTP Basic `Authorization` header from `AVALARA_ACCOUNT_ID` and
 * `AVALARA_LICENSE_KEY`, read on each call (so a secret resolved into
 * `process.env` after import is used) and trimmed of the stray whitespace or
 * newline a secret file often carries.
 *
 * @returns The header value.
 * @throws {Error} A tagged config-missing error (503, `config.notConfigured`)
 *   naming the missing variable, or a configuration error when the account ID
 *   is not a number.
 */
const resolveAuthorization = (): string => {
  const accountId = process.env.AVALARA_ACCOUNT_ID?.trim()
  if (!accountId) throw configNotConfiguredError('AVALARA_ACCOUNT_ID', 'Sales tax calculation')
  const licenseKey = process.env.AVALARA_LICENSE_KEY?.trim()
  if (!licenseKey) throw configNotConfiguredError('AVALARA_LICENSE_KEY', 'Sales tax calculation')
  if (!ACCOUNT_ID.test(accountId)) {
    // The value is not echoed: a license key pasted into the wrong variable must not reach a log.
    throw new Error(
      'AVALARA_ACCOUNT_ID must be your numeric AvaTax account ID (digits only, e.g. 2000123456) — ' +
        'not the license key, a username or a company code.',
    )
  }
  return `Basic ${Buffer.from(`${accountId}:${licenseKey}`, 'utf8').toString('base64')}`
}

/**
 * Reads `AVALARA_COMPANY_CODE` on each call, trimmed.
 *
 * @returns The company code, or `undefined` (the account's default company) when unset.
 * @throws {Error} When it is longer than AvaTax's 25 characters.
 */
export const resolveAvalaraCompanyCode = (): string | undefined => {
  const companyCode = toNonEmptyString(process.env.AVALARA_COMPANY_CODE)
  if (companyCode !== undefined && companyCode.length > MAX_COMPANY_CODE_LENGTH) {
    throw new Error(
      `AVALARA_COMPANY_CODE must be at most ${MAX_COMPANY_CODE_LENGTH} characters ` +
        `(the company code shown in AvaTax), got ${companyCode.length}; unset it to use the default company.`,
    )
  }
  return companyCode
}

/**
 * Resolves the API base URL from the environment on each call:
 * `AVALARA_BASE_URL` when set (trailing slashes trimmed), otherwise the
 * sandbox when `AVALARA_SANDBOX` is true, otherwise production.
 *
 * @returns The base URL without a trailing slash.
 * @throws {Error} When `AVALARA_BASE_URL` is not a plain http(s) URL, or
 *   `AVALARA_SANDBOX` is not a recognizable true / false value.
 */
export const resolveAvalaraBaseUrl = (): string => {
  const override = process.env.AVALARA_BASE_URL?.trim().replace(/\/+$/, '')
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
        'AVALARA_BASE_URL must be an http(s) URL with no query, fragment or credentials ' +
          `(e.g. ${AVALARA_DEFAULT_BASE_URL}); unset it to use AvaTax directly.`,
      )
    }
    return override
  }

  const sandbox = (process.env.AVALARA_SANDBOX ?? '').trim().toLowerCase()
  if (SANDBOX_ON.includes(sandbox)) return AVALARA_SANDBOX_BASE_URL
  if (SANDBOX_OFF.includes(sandbox)) return AVALARA_DEFAULT_BASE_URL
  throw new Error(
    `AVALARA_SANDBOX must be true or false (also 1 / 0, yes / no, on / off), got ${JSON.stringify(process.env.AVALARA_SANDBOX)}; ` +
      'unset it to use production.',
  )
}

/**
 * Sends one authenticated request to AvaTax and maps the JSON it answered.
 * @param operation - The provider operation (for telemetry).
 * @param path - The path (and query) after the base URL, starting with `/`.
 * @param init - The method, and the JSON body for a POST.
 * @param init.method - The HTTP method.
 * @param init.body - The serialized JSON body, for a POST.
 * @param timeoutMs - How long the request may take.
 * @param parse - Maps the JSON object to the result, or says what is wrong with it.
 * @returns The mapped result.
 * @throws {Error} A tagged config-missing error when `AVALARA_ACCOUNT_ID` or
 *   `AVALARA_LICENSE_KEY` is not set, or a configuration error for a malformed
 *   account ID, `AVALARA_BASE_URL` or `AVALARA_SANDBOX`.
 * @throws {AvalaraApiError} When AvaTax gave no usable answer.
 */
const request = async <T>(
  operation: AvalaraOperation,
  path: string,
  init: { method: 'GET' | 'POST'; body?: string },
  timeoutMs: number,
  parse: (body: Record<string, unknown>) => AvalaraParseResult<T>,
): Promise<T> => {
  const authorization = resolveAuthorization()
  const url = `${resolveAvalaraBaseUrl()}${path}`

  let response: Response
  let text: string
  try {
    response = await fetch(url, {
      method: init.method,
      redirect: 'error',
      headers: {
        Accept: 'application/json',
        Authorization: authorization,
        'X-Avalara-Client': AVALARA_CLIENT_HEADER,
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
      timedOut ? 'AvalaraTimeout' : 'AvalaraNetworkError',
      new AvalaraApiError(
        timedOut
          ? `AvaTax request timed out after ${timeoutMs} ms`
          : 'AvaTax request failed before a response arrived',
        { cause: error },
      ),
    )
  }

  const parsed = parseJson(text)
  const body = parsed ?? (text.slice(0, 500) || undefined)

  if (!response.ok) {
    const { code, detail } = errorFields(parsed)
    const reason = [code, detail].filter(Boolean).join(': ')
    throw failure(
      operation,
      `AvalaraHttp${response.status}`,
      new AvalaraApiError(`AvaTax API error ${response.status}${reason ? ` (${reason})` : ''}`, {
        status: response.status,
        code,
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
      'AvalaraInvalidResponse',
      new AvalaraApiError(`AvaTax returned an unusable answer: ${mapped.problem}`, {
        status: response.status,
        body,
      }),
    )
  }
  return mapped.value
}

/**
 * Calculates the tax for an order (`POST /transactions/create?$include=Details`).
 * `AVALARA_COMPANY_CODE`, when set, fills the body's `companyCode` unless the
 * body already names one.
 *
 * @param transaction - The AvaTax request body (build it with `toAvalaraTransactionRequest()`).
 * @param options - Request options.
 * @returns The tax to collect, mapped to the core result (see `parseAvalaraTransaction()`).
 * @throws {Error} A tagged config-missing error when the credentials are not set.
 * @throws {AvalaraApiError} When AvaTax gave no usable answer.
 */
export async function fetchAvalaraTransaction(
  transaction: AvalaraTransactionRequest,
  options: AvalaraRequestOptions = {},
): Promise<TaxCalculationResult> {
  const timeoutMs = resolveTimeout(options.timeoutMs, AVALARA_TIMEOUT_MS)
  const companyCode = transaction.companyCode ?? resolveAvalaraCompanyCode()
  const sent: AvalaraTransactionRequest =
    companyCode === undefined ? transaction : { ...transaction, companyCode }
  return request(
    'calculateTax',
    '/transactions/create?$include=Details',
    { method: 'POST', body: JSON.stringify(sent) },
    timeoutMs,
    (body) => parseAvalaraTransaction(body, sent),
  )
}

/**
 * Looks up the sales tax rate for a US ZIP code (`GET /taxrates/bypostalcode`).
 *
 * The ZIP code is checked HERE, where it enters the URL, so no caller can
 * reach another AvaTax endpoint or add query parameters through it.
 *
 * @param rateRequest - The ZIP code and country (build it with `toAvalaraRateRequest()`).
 * @param options - Request options.
 * @returns The rate, mapped to the core result (see `parseAvalaraRate()`).
 * @throws {TypeError} When the country is not `'US'` or the postal code is not five digits.
 * @throws {Error} A tagged config-missing error when the credentials are not set.
 * @throws {AvalaraApiError} When AvaTax gave no usable answer.
 */
export async function fetchAvalaraRate(
  rateRequest: AvalaraRateRequest,
  options: AvalaraRequestOptions = {},
): Promise<TaxRateResult> {
  if (rateRequest.country !== 'US') {
    throw new TypeError(
      `AvaTax rate lookups cover US ZIP codes only, got country ${JSON.stringify(rateRequest.country)}`,
    )
  }
  if (typeof rateRequest.postalCode !== 'string' || !FIVE_DIGIT_ZIP.test(rateRequest.postalCode)) {
    throw new TypeError(
      `AvaTax rate lookups take a five-digit US ZIP code (e.g. '90404'), got ${JSON.stringify(rateRequest.postalCode)}`,
    )
  }
  const timeoutMs = resolveTimeout(options.timeoutMs, AVALARA_TIMEOUT_MS)
  const query = new URLSearchParams({
    country: rateRequest.country,
    postalCode: rateRequest.postalCode,
  })
  return request(
    'getRate',
    `/taxrates/bypostalcode?${query.toString()}`,
    { method: 'GET' },
    timeoutMs,
    (body) => parseAvalaraRate(body, rateRequest),
  )
}
