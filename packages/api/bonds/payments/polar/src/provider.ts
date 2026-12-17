/**
 * Polar REST transport and normalization for molecule.dev.
 *
 * Talks to Polar's v1 REST API with the runtime's global `fetch` — no vendor
 * SDK, no HTTP client dependency — and maps Polar subscriptions onto the
 * provider-agnostic `@molecule/api-payments` result types.
 *
 * @see https://polar.sh/docs/api-reference/current/introduction
 *
 * @remarks
 * Every request is pinned to one dated API version with the `Polar-Version`
 * header ({@link POLAR_API_VERSION}, overridable with `POLAR_API_VERSION`).
 * Polar serves an unpinned request with its "Current" version, which changes
 * every quarter, so an unpinned integration changes contract without a deploy.
 * A pinned version is retired about nine months after release, and a retired
 * one answers `404` without echoing the header — reported here as a
 * {@link PolarApiError} with code `ApiVersionNotServed` that names the fix.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'
import type { NormalizedSubscription, SubscriptionStatus } from '@molecule/api-payments'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  PolarCheckout,
  PolarCheckoutOptions,
  PolarCustomerSession,
  PolarCustomerSessionOptions,
  PolarErrorBody,
  PolarOrder,
  PolarProduct,
  PolarSubscription,
  PolarSubscriptionUpdate,
  PolarValidationIssue,
} from './types.js'

const logger = getLogger()

/** The name this bond registers under: `bond('payments', 'polar', paymentProvider)`. */
export const POLAR_PROVIDER_NAME = 'polar'

/**
 * Polar's production REST base URL, including the `/v1` path segment.
 *
 * `POLAR_ENVIRONMENT=sandbox` selects {@link POLAR_SANDBOX_BASE_URL} instead,
 * and `POLAR_BASE_URL` overrides both.
 */
export const POLAR_DEFAULT_BASE_URL = 'https://api.polar.sh/v1'

/** Polar's sandbox REST base URL, selected by `POLAR_ENVIRONMENT=sandbox`. */
export const POLAR_SANDBOX_BASE_URL = 'https://sandbox-api.polar.sh/v1'

/**
 * The dated Polar API version this bond's types were written against, sent as
 * the `Polar-Version` header on every request. Override it with
 * `POLAR_API_VERSION`.
 */
export const POLAR_API_VERSION = '2026-10'

/**
 * The placeholder Polar replaces with the checkout session id wherever it
 * appears in a checkout's `success_url`.
 */
export const POLAR_CHECKOUT_ID_PLACEHOLDER = '{CHECKOUT_ID}'

/**
 * How long one Polar request may take before it is aborted, in milliseconds.
 * Polar gives a webhook endpoint 10 seconds to answer, and handling a webhook
 * makes one request, so this stays under that.
 */
export const POLAR_REQUEST_TIMEOUT_MS = 8_000

/**
 * A failed call to the Polar REST API: a non-2xx response, or a 2xx response
 * this bond cannot read.
 *
 * `status` is the HTTP status, `code` is Polar's machine-readable `error` name
 * (`ResourceNotFound`, `Unauthorized`, …) or one of this bond's own
 * (`ApiVersionNotServed`, `UnexpectedResponse`), and `body` is the parsed
 * error body. Deliberately NOT tagged with `statusCode` / `errorKey`: Polar's
 * status describes OUR request to Polar (a 401 is a bad token, a 403 a missing
 * scope), not the caller's request to the app, so the API middleware must fall
 * through to its generic 500 rather than echo it.
 */
export class PolarApiError extends Error {
  /** HTTP status of the Polar response. */
  readonly status: number
  /** Polar's error name from the body, or this bond's own code, when there is one. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: PolarErrorBody | undefined

  /**
   * Creates a Polar API error.
   *
   * @param message - What went wrong, including the status and Polar's own detail.
   * @param status - The HTTP status of the Polar response.
   * @param code - Polar's error name, or this bond's own code.
   * @param body - The parsed error body, when the response was a JSON object.
   */
  constructor(message: string, status: number, code?: string, body?: PolarErrorBody) {
    super(message)
    this.name = 'PolarApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The value to check.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether a parsed value has the fields this bond reads off a Polar subscription.
 *
 * @param value - A parsed response body or webhook `data` object.
 * @returns `true` when `id`, `status`, `customer_id` and `product_id` are all strings.
 */
export const isPolarSubscription = (value: unknown): value is PolarSubscription =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.status === 'string' &&
  typeof value.customer_id === 'string' &&
  typeof value.product_id === 'string'

/**
 * Whether a parsed value has the fields this bond reads off a Polar checkout session.
 *
 * @param value - A parsed response body.
 * @returns `true` when `id` and `status` are both strings.
 */
export const isPolarCheckout = (value: unknown): value is PolarCheckout =>
  isRecord(value) && typeof value.id === 'string' && typeof value.status === 'string'

/**
 * Whether a parsed value has the fields this bond reads off a Polar order.
 *
 * @param value - A parsed response item or webhook `data` object.
 * @returns `true` when `id`, `status` and `customer_id` are all strings.
 */
export const isPolarOrder = (value: unknown): value is PolarOrder =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.status === 'string' &&
  typeof value.customer_id === 'string'

/**
 * Whether a parsed value has the fields this bond reads off a Polar product.
 *
 * @param value - A parsed response body.
 * @returns `true` when `id` is a string.
 */
const isPolarProduct = (value: unknown): value is PolarProduct =>
  isRecord(value) && typeof value.id === 'string'

/**
 * Whether a parsed value has the fields this bond reads off a Polar customer session.
 *
 * @param value - A parsed response body.
 * @returns `true` when `id` and `customer_portal_url` are both strings.
 */
const isPolarCustomerSession = (value: unknown): value is PolarCustomerSession =>
  isRecord(value) && typeof value.id === 'string' && typeof value.customer_portal_url === 'string'

/**
 * Whether a parsed value is a Polar list response.
 *
 * @param value - A parsed response body.
 * @returns `true` when `items` is an array.
 */
const isPolarList = (value: unknown): value is { items: unknown[] } =>
  isRecord(value) && Array.isArray(value.items)

/**
 * Builds the tagged error for a `POLAR_ENVIRONMENT` that names no Polar
 * environment. Tagged like `configNotConfiguredError` so the API answers a 503
 * that says what to fix, instead of silently calling production with a sandbox
 * token and reporting Polar's 401.
 *
 * @returns An Error tagged with `statusCode: 503` and `errorKey: 'config.notConfigured'`.
 */
const invalidEnvironmentError = (): Error & { statusCode: number; errorKey: string } =>
  Object.assign(
    new Error(
      'POLAR_ENVIRONMENT must be "production" or "sandbox" — Polar payments are disabled. ' +
        'Fix the value in api/.env, or remove it to use production.',
    ),
    { statusCode: 503, errorKey: 'config.notConfigured' },
  )

/**
 * Resolves the Polar REST base URL. Read on every call, so a value resolved
 * into `process.env` after import is honoured.
 *
 * @returns `POLAR_BASE_URL` when set, else the sandbox URL when `POLAR_ENVIRONMENT` is `sandbox`, else the production URL — with any trailing slash removed.
 * @throws {Error} A tagged config error when `POLAR_ENVIRONMENT` is set to anything but `production` or `sandbox`.
 */
export const getBaseUrl = (): string => {
  const override = process.env.POLAR_BASE_URL?.trim()
  if (override) return override.replace(/\/+$/, '')

  const environment = (process.env.POLAR_ENVIRONMENT ?? '').trim().toLowerCase()
  if (environment === '' || environment === 'production') return POLAR_DEFAULT_BASE_URL
  if (environment === 'sandbox') return POLAR_SANDBOX_BASE_URL

  throw invalidEnvironmentError()
}

/**
 * Resolves the Polar API version to pin requests to.
 *
 * @returns `POLAR_API_VERSION` from the environment when set, else {@link POLAR_API_VERSION}.
 */
export const getApiVersion = (): string =>
  process.env.POLAR_API_VERSION?.trim() || POLAR_API_VERSION

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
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
 * Narrows a parsed error response to Polar's `{ error, detail }` shape.
 *
 * Validation issues keep only `loc`, `msg` and `type` — Polar also echoes the
 * rejected `input`, which is request content and has no place on an error
 * that gets logged.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): PolarErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined

  const detail = parsed.detail
  const issues: PolarValidationIssue[] | undefined = Array.isArray(detail)
    ? detail.filter(isRecord).map((issue) => ({
        loc: Array.isArray(issue.loc)
          ? issue.loc.filter(
              (part): part is string | number =>
                typeof part === 'string' || typeof part === 'number',
            )
          : undefined,
        msg: typeof issue.msg === 'string' ? issue.msg : undefined,
        type: typeof issue.type === 'string' ? issue.type : undefined,
      }))
    : undefined

  return {
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    detail: typeof detail === 'string' ? detail : issues,
  }
}

/**
 * Renders the human-readable part of a Polar error body.
 *
 * @param body - The parsed error body, if the response was a JSON object.
 * @param rawBody - The raw response text, used when the body carried no detail.
 * @returns Polar's detail string, the validation issues joined as `field: message`, or the start of the raw body.
 */
const describeErrorDetail = (body: PolarErrorBody | undefined, rawBody: string): string => {
  if (typeof body?.detail === 'string' && body.detail) return body.detail
  if (Array.isArray(body?.detail) && body.detail.length > 0) {
    return body.detail
      .map((issue) => `${(issue.loc ?? []).join('.') || 'request'}: ${issue.msg ?? 'invalid'}`)
      .join('; ')
  }
  return rawBody.trim().slice(0, 200) || 'no response body'
}

/** One request to the Polar REST API. */
interface PolarRequest {
  /** The exported function making the request — the telemetry and log label. */
  operation: string
  /** The HTTP method. */
  method: 'GET' | 'POST' | 'PATCH'
  /** The path after the base URL, starting with `/`. */
  path: string
  /** The JSON request body, when the method takes one. */
  body?: unknown
}

/** The configuration one request runs with, resolved from the environment when it starts. */
interface PolarRequestConfig {
  /** The organization access token. */
  accessToken: string
  /** The REST base URL, without a trailing slash. */
  baseUrl: string
  /** The API version to pin the request to. */
  apiVersion: string
}

/**
 * Reads the request configuration from the environment. Called INSIDE every
 * request — never at import time — so secrets resolved into `process.env`
 * after this module loads are the ones used.
 *
 * @returns The access token, base URL and API version.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset or `POLAR_ENVIRONMENT` is invalid — BEFORE any network call.
 */
const resolveRequestConfig = (): PolarRequestConfig => {
  const accessToken = process.env.POLAR_ACCESS_TOKEN?.trim()
  if (!accessToken) {
    // Fail BEFORE the network call with the tagged error, not by sending
    // `Bearer undefined` and reporting Polar's 401 — that reads as "wrong
    // token" when the real cause is "no token at all".
    throw configNotConfiguredError('POLAR_ACCESS_TOKEN', 'Polar payments')
  }
  return { accessToken, baseUrl: getBaseUrl(), apiVersion: getApiVersion() }
}

/**
 * Sends one request and returns its validated JSON body.
 *
 * @param config - The resolved access token, base URL and API version.
 * @param request - The method, path and body.
 * @param guard - Accepts the parsed 2xx body, or rejects a shape this bond cannot read.
 * @returns The parsed, validated response body.
 * @throws {PolarApiError} On a non-2xx response, or a 2xx response the guard rejects.
 */
const execute = async <T>(
  config: PolarRequestConfig,
  request: PolarRequest,
  guard: (value: unknown) => value is T,
): Promise<T> => {
  const hasBody = request.body !== undefined
  const response = await fetch(`${config.baseUrl}${request.path}`, {
    method: request.method,
    redirect: 'error',
    signal: AbortSignal.timeout(POLAR_REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${config.accessToken}`,
      Accept: 'application/json',
      'Polar-Version': config.apiVersion,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
  })

  const text = await response.text()
  const parsed = parseJson(text)

  if (!response.ok) {
    const body = toErrorBody(parsed)

    // Polar echoes `Polar-Version` on every response it serves under a version
    // — a wrong path included. A 404 WITHOUT it means the version itself was
    // not recognized: retired, or mistyped in POLAR_API_VERSION.
    if (response.status === 404 && !response.headers.get('polar-version')) {
      throw new PolarApiError(
        `Polar API error 404 (ApiVersionNotServed): Polar did not serve API version "${config.apiVersion}". ` +
          'It has been retired or is mistyped — set POLAR_API_VERSION to a supported version ' +
          '(https://polar.sh/docs/api-reference/current/versioning) or upgrade ' +
          '@molecule/api-payments-polar. A POLAR_BASE_URL that is not a Polar API also answers this way.',
        response.status,
        'ApiVersionNotServed',
        body,
      )
    }

    throw new PolarApiError(
      `Polar API error ${response.status}${body?.error ? ` (${body.error})` : ''}: ${describeErrorDetail(body, text)}`,
      response.status,
      body?.error,
      body,
    )
  }

  if (!guard(parsed)) {
    throw new PolarApiError(
      `Polar ${request.operation} answered ${response.status} with a body this bond cannot read.`,
      response.status,
      'UnexpectedResponse',
    )
  }

  return parsed
}

/**
 * Names a failure for telemetry. The name is the class the failure is grouped
 * and throttled by, so it carries the status but never request content.
 *
 * @param error - The thrown value.
 * @returns `PolarApiVersionNotServed` / `PolarUnexpectedResponse` for this bond's own codes, `PolarHttp<status>` for any other API error, `PolarTimeout` for an aborted request, else `PolarNetworkError`.
 */
const failureName = (error: unknown): string => {
  if (error instanceof PolarApiError) {
    return error.code === 'ApiVersionNotServed' || error.code === 'UnexpectedResponse'
      ? `Polar${error.code}`
      : `PolarHttp${error.status}`
  }
  return error instanceof Error && error.name === 'TimeoutError'
    ? 'PolarTimeout'
    : 'PolarNetworkError'
}

/**
 * Reports a failed Polar request to error telemetry and the log.
 *
 * @param operation - The exported function that made the request.
 * @param error - The thrown value.
 */
const reportFailure = (operation: string, error: unknown): void => {
  const code = error instanceof PolarApiError ? error.code : undefined
  trackBondFailure({
    bond: 'payments-polar',
    operation,
    error: { name: failureName(error) },
    ...(code ? { detail: code } : {}),
  })
  logger.error(`Polar ${operation} failed:`, error)
}

/**
 * Sends a request that must succeed. Any failure is reported to telemetry and
 * rethrown.
 *
 * @param request - The method, path and body.
 * @param guard - Accepts the parsed 2xx body, or rejects a shape this bond cannot read.
 * @returns The parsed, validated response body.
 * @throws {Error} A tagged config-not-configured error when the bond is not configured — BEFORE any network call.
 * @throws {PolarApiError} On a non-2xx response, or a 2xx response the guard rejects.
 */
const polarRequest = async <T>(
  request: PolarRequest,
  guard: (value: unknown) => value is T,
): Promise<T> => {
  const config = resolveRequestConfig()
  try {
    return await execute(config, request, guard)
  } catch (error) {
    reportFailure(request.operation, error)
    throw error
  }
}

/**
 * Whether an error means "Polar has no object with that id".
 *
 * A `404` counts only with Polar's `ResourceNotFound` body — a bare `404` is a
 * wrong path or a retired API version, which are failures. A `422` on a
 * lookup is Polar rejecting the id's FORMAT (ids are UUIDs), which for an id a
 * caller supplied is the same answer as "not found".
 *
 * @param error - The thrown value.
 * @returns `true` when the lookup simply found nothing.
 */
const isMissingResource = (error: unknown): boolean =>
  error instanceof PolarApiError &&
  ((error.status === 404 && error.code === 'ResourceNotFound') || error.status === 422)

/**
 * Looks one object up by id. "No such object" is an ordinary answer for an id
 * a caller supplied, so it resolves `null` and is NOT reported as a failure;
 * everything else is reported and rethrown.
 *
 * @param request - The method and path.
 * @param guard - Accepts the parsed 2xx body, or rejects a shape this bond cannot read.
 * @returns The object, or `null` when Polar has none with that id.
 * @throws {Error} A tagged config-not-configured error when the bond is not configured — BEFORE any network call.
 * @throws {PolarApiError} On any other non-2xx response, or a 2xx response the guard rejects.
 */
const polarLookup = async <T>(
  request: PolarRequest,
  guard: (value: unknown) => value is T,
): Promise<T | null> => {
  const config = resolveRequestConfig()
  try {
    return await execute(config, request, guard)
  } catch (error) {
    if (isMissingResource(error)) return null
    reportFailure(request.operation, error)
    throw error
  }
}

/**
 * Creates a hosted checkout session for one product.
 *
 * `POST /checkouts/`. Send the buyer to the returned `url`. After paying, Polar
 * returns them to `successUrl` with `{CHECKOUT_ID}` replaced by the session id
 * — which proves nothing by itself: verify that id server-side.
 *
 * @param options - The product, the redirect URLs, and who is buying.
 * @returns The created checkout session.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar rejects the request.
 * @see https://polar.sh/docs/api-reference/current/checkouts/create-checkout-session
 */
export const createCheckoutSession = async (
  options: PolarCheckoutOptions,
): Promise<PolarCheckout> =>
  polarRequest(
    {
      operation: 'createCheckoutSession',
      method: 'POST',
      path: '/checkouts/',
      body: {
        products: [options.productId],
        success_url: options.successUrl,
        ...(options.returnUrl ? { return_url: options.returnUrl } : {}),
        ...(options.externalCustomerId ? { external_customer_id: options.externalCustomerId } : {}),
        ...(options.metadata ? { metadata: options.metadata } : {}),
        ...(options.seats === undefined ? {} : { seats: options.seats }),
        ...(options.units === undefined ? {} : { units: options.units }),
      },
    },
    isPolarCheckout,
  )

/**
 * Fetches a checkout session by id.
 *
 * `GET /checkouts/{id}`.
 *
 * @param checkoutId - The checkout session id — what replaced `{CHECKOUT_ID}` in the success URL.
 * @returns The checkout session, or `null` when Polar has none with that id.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar answers with any failure other than "not found".
 */
export const getCheckoutSession = async (checkoutId: string): Promise<PolarCheckout | null> => {
  if (!checkoutId) return null
  return polarLookup(
    {
      operation: 'getCheckoutSession',
      method: 'GET',
      path: `/checkouts/${encodeURIComponent(checkoutId)}`,
    },
    isPolarCheckout,
  )
}

/**
 * Fetches a subscription by id.
 *
 * `GET /subscriptions/{id}`.
 *
 * @param subscriptionId - The Polar subscription id.
 * @returns The subscription, or `null` when Polar has none with that id.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar answers with any failure other than "not found".
 */
export const getSubscription = async (
  subscriptionId: string,
): Promise<PolarSubscription | null> => {
  if (!subscriptionId) return null
  return polarLookup(
    {
      operation: 'getSubscription',
      method: 'GET',
      path: `/subscriptions/${encodeURIComponent(subscriptionId)}`,
    },
    isPolarSubscription,
  )
}

/**
 * Updates a subscription: changes its plan, seats or units, schedules or
 * undoes a cancellation at period end, or revokes it immediately.
 *
 * `PATCH /subscriptions/{id}`. Polar accepts ONE kind of change per request.
 * It answers `402` when a charge the change needs fails, `403` when the
 * subscription is canceled, scheduled to cancel or not active, and `409` when
 * another update is still pending.
 *
 * @param subscriptionId - The Polar subscription id.
 * @param update - The single change to make.
 * @returns The updated subscription.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar rejects the change.
 */
export const updateSubscription = async (
  subscriptionId: string,
  update: PolarSubscriptionUpdate,
): Promise<PolarSubscription> =>
  polarRequest(
    {
      operation: 'updateSubscription',
      method: 'PATCH',
      path: `/subscriptions/${encodeURIComponent(subscriptionId)}`,
      body: update,
    },
    isPolarSubscription,
  )

/**
 * Fetches a product by id.
 *
 * `GET /products/{id}`.
 *
 * @param productId - The Polar product id.
 * @returns The product, or `null` when Polar has none with that id.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar answers with any failure other than "not found".
 */
export const getProduct = async (productId: string): Promise<PolarProduct | null> => {
  if (!productId) return null
  return polarLookup(
    {
      operation: 'getProduct',
      method: 'GET',
      path: `/products/${encodeURIComponent(productId)}`,
    },
    isPolarProduct,
  )
}

/**
 * Lists the orders a checkout session created.
 *
 * `GET /orders/?checkout_id=…`. A checkout's `succeeded` status never changes,
 * so the order is where a later refund shows.
 *
 * @param checkoutId - The checkout session id.
 * @returns The orders created by that checkout; an empty array when there are none.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar rejects the request.
 */
export const listCheckoutOrders = async (checkoutId: string): Promise<PolarOrder[]> => {
  const list = await polarRequest(
    {
      operation: 'listCheckoutOrders',
      method: 'GET',
      path: `/orders/?checkout_id=${encodeURIComponent(checkoutId)}`,
    },
    isPolarList,
  )
  return list.items.filter(isPolarOrder)
}

/**
 * Creates a customer session — a short-lived, pre-authenticated link to the
 * customer's Polar Customer Portal, where they change payment method, plan and
 * seats, download invoices, or cancel.
 *
 * `POST /customer-sessions/`.
 *
 * @param options - The customer (by Polar id, or by the id in your system) and where the portal's back button leads.
 * @returns The customer session; redirect the customer to its `customer_portal_url`.
 * @throws {TypeError} When neither `customerId` nor `externalCustomerId` is given.
 * @throws {Error} A tagged config-not-configured error when `POLAR_ACCESS_TOKEN` is unset — BEFORE any network call.
 * @throws {PolarApiError} When Polar rejects the request.
 */
export const createCustomerSession = async (
  options: PolarCustomerSessionOptions,
): Promise<PolarCustomerSession> => {
  if (!options.customerId && !options.externalCustomerId) {
    throw new TypeError('A Polar customer session needs a customerId or an externalCustomerId.')
  }
  return polarRequest(
    {
      operation: 'createCustomerSession',
      method: 'POST',
      path: '/customer-sessions/',
      body: {
        ...(options.customerId
          ? { customer_id: options.customerId }
          : { external_customer_id: options.externalCustomerId }),
        ...(options.returnUrl ? { return_url: options.returnUrl } : {}),
      },
    },
    isPolarCustomerSession,
  )
}

/**
 * Parses a Polar ISO 8601 timestamp to milliseconds since the epoch.
 *
 * @param value - The timestamp string, `null`, or `undefined`.
 * @returns The millisecond timestamp, or `undefined` when absent or unparseable.
 */
const toMs = (value: string | null | undefined): number | undefined => {
  if (!value) return undefined
  const ms = Date.parse(value)
  return Number.isNaN(ms) ? undefined : ms
}

/**
 * Maps a Polar subscription status onto the payments core's normalized status
 * vocabulary.
 *
 * @param status - The raw Polar status.
 * @returns `active` and `trialing` as themselves; `past_due` and `paused` as themselves; `incomplete` as `pending`; `canceled` and `unpaid` (payment retries exhausted) as `canceled`; `incomplete_expired` and `trial_ended` as `expired`; anything else as `unknown`.
 */
export const normalizeSubscriptionStatus = (status: string | undefined): SubscriptionStatus => {
  switch (status) {
    case 'active':
      return 'active'
    case 'trialing':
      return 'trialing'
    case 'past_due':
      return 'past_due'
    case 'paused':
      return 'paused'
    case 'incomplete':
      return 'pending'
    case 'canceled':
    case 'unpaid':
      return 'canceled'
    case 'incomplete_expired':
    case 'trial_ended':
      return 'expired'
    default:
      return 'unknown'
  }
}

/**
 * The moment a subscription's paid access runs out.
 *
 * @param subscription - The Polar subscription.
 * @returns `current_period_end` (falling back to `ends_at`) in milliseconds since the epoch, or `undefined` when the subscription carries neither.
 */
export const getSubscriptionPeriodEnd = (subscription: PolarSubscription): number | undefined =>
  toMs(subscription.current_period_end) ?? toMs(subscription.ends_at)

/**
 * The moment a subscription's paid access runs out, as the ISO 8601 string the
 * payments core's `expiresAt` fields carry.
 *
 * @param subscription - The Polar subscription.
 * @returns The period end as an ISO 8601 string, or `undefined` when the subscription carries none.
 */
export const getSubscriptionExpiresAt = (subscription: PolarSubscription): string | undefined => {
  const periodEnd = getSubscriptionPeriodEnd(subscription)
  return periodEnd === undefined ? undefined : new Date(periodEnd).toISOString()
}

/**
 * Whether a Polar subscription currently confers access.
 *
 * Only `active` and `trialing` do — a subscription canceled AT PERIOD END is
 * still `active` until then, while `past_due`, `paused` and `trial_ended` have
 * already lost Polar's own benefits. The period end must also be known and in
 * the future: a subscription without one would be granted with no expiry.
 *
 * @param subscription - The subscription to check, or `null`.
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns `true` when the status is `active` or `trialing`, the subscription has not ended, and its period end is in the future.
 */
export const isSubscriptionActive = (
  subscription: PolarSubscription | null,
  now: number = Date.now(),
): boolean => {
  if (!subscription) return false
  if (subscription.status !== 'active' && subscription.status !== 'trialing') return false
  if (subscription.ended_at) return false

  const periodEnd = getSubscriptionPeriodEnd(subscription)
  return periodEnd !== undefined && periodEnd > now
}

/**
 * Whether a subscription will renew at the end of the current period.
 *
 * @param subscription - The subscription to check.
 * @returns `true` when it is `active` or `trialing` and neither scheduled to end nor ended.
 */
export const willSubscriptionRenew = (subscription: PolarSubscription): boolean =>
  (subscription.status === 'active' || subscription.status === 'trialing') &&
  subscription.cancel_at_period_end !== true &&
  !subscription.ends_at &&
  !subscription.ended_at

/**
 * The id of the price a subscription is billed at.
 *
 * Polar sells PRODUCTS — a checkout is started with a product id — so the
 * product id is the identifier to register plans under. The price id is
 * surfaced as well for catalogues that were registered by price.
 *
 * @param subscription - The Polar subscription.
 * @returns The first price's id, or `undefined` when the subscription lists none.
 */
export const getSubscriptionPriceId = (subscription: PolarSubscription): string | undefined => {
  const id = subscription.prices?.[0]?.id
  return typeof id === 'string' && id ? id : undefined
}

/**
 * Which checkout/subscription field carries a quantity for a product.
 *
 * Polar has no generic quantity: a seat-based price is sold in `seats`, a
 * unit-based price in `units`, and every other price exactly once.
 *
 * @param product - The Polar product.
 * @returns `'seats'` for a seat-based price, `'units'` for a unit-based price, else `null`.
 */
export const getQuantityField = (product: PolarProduct): 'seats' | 'units' | null => {
  const amountTypes = (product.prices ?? []).map((price) => price.amount_type)
  if (amountTypes.includes('seat_based')) return 'seats'
  if (amountTypes.includes('unit_based')) return 'units'
  return null
}

/**
 * Normalizes a Polar subscription to the provider-agnostic
 * `NormalizedSubscription` interface.
 *
 * @param subscription - The Polar subscription to normalize.
 * @param now - Current time in milliseconds since the epoch; injectable for tests.
 * @returns A `NormalizedSubscription` with provider set to `'polar'` and dates converted to millisecond timestamps.
 */
export const normalizeSubscription = (
  subscription: PolarSubscription,
  now: number = Date.now(),
): NormalizedSubscription => ({
  provider: POLAR_PROVIDER_NAME,
  subscriptionId: subscription.id,
  productId: subscription.product_id,
  status: normalizeSubscriptionStatus(subscription.status),
  isActive: isSubscriptionActive(subscription, now),
  currentPeriodStart: toMs(subscription.current_period_start),
  currentPeriodEnd: getSubscriptionPeriodEnd(subscription),
  willRenew: willSubscriptionRenew(subscription),
  canceledAt: toMs(subscription.canceled_at) ?? toMs(subscription.ended_at),
  rawData: subscription,
})
