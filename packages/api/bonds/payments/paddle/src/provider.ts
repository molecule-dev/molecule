/**
 * Paddle Billing API client — a thin `fetch` wrapper around the subscription,
 * transaction and customer-portal endpoints this bond uses, plus the helpers
 * that turn a Paddle subscription into molecule's normalized shapes.
 *
 * @see https://developer.paddle.com/api-reference/overview
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import {
  isActiveStatus,
  type NormalizedSubscription,
  type SubscriptionStatus,
} from '@molecule/api-payments'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  PaddleEffectiveFrom,
  PaddleEnvironment,
  PaddleErrorBody,
  PaddleErrorDetail,
  PaddlePortalSession,
  PaddleRequestOptions,
  PaddleSubscription,
  PaddleSubscriptionItem,
  PaddleSubscriptionUpdateRequest,
  PaddleTransaction,
  PaddleTransactionCreateRequest,
} from './types.js'

/** Paddle's production REST API base URL. Override with `PADDLE_BASE_URL`. */
export const PADDLE_DEFAULT_BASE_URL = 'https://api.paddle.com'

/** Paddle's sandbox REST API base URL, used when `PADDLE_ENVIRONMENT=sandbox`. */
export const PADDLE_SANDBOX_BASE_URL = 'https://sandbox-api.paddle.com'

/** The Paddle API version this bond is written against, sent as the `Paddle-Version` header. */
export const PADDLE_API_VERSION = '1'

/** How long a Paddle API request may take before it is aborted, in milliseconds. */
export const PADDLE_REQUEST_TIMEOUT_MS = 15_000

/** How many times {@link getSettledTransaction} reads a transaction that is paid but not yet completed. */
export const TRANSACTION_SETTLE_ATTEMPTS = 4

/** How long {@link getSettledTransaction} waits between reads, in milliseconds. */
export const TRANSACTION_SETTLE_DELAY_MS = 750

/** The `bond` name every failure of this package is reported under. */
const BOND_NAME = 'payments-paddle'

/** Longest slice of a non-JSON response body quoted in an error message. */
const MAX_RAW_BODY_IN_MESSAGE = 200

/**
 * A response from the Paddle API that the bond cannot use: a non-2xx status, or
 * a 2xx whose body is not the `{ data: { … } }` envelope Paddle documents.
 *
 * `status` is the HTTP status, `code` is Paddle's machine-readable error code
 * (e.g. `subscription_locked_pending_changes`, `forbidden`,
 * `transaction_default_checkout_url_not_set`) when the body carried one, and
 * `body` is the parsed `error` object. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Paddle's status describes OUR request to Paddle (a
 * 401 is a bad key, a 403 a key without the permission), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class PaddleApiError extends Error {
  /** HTTP status of the Paddle response. */
  readonly status: number
  /** Paddle's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed `error` object, when the response carried one. */
  readonly body: PaddleErrorBody | undefined

  /**
   * Builds the error from a Paddle response.
   * @param status - HTTP status of the response.
   * @param body - The parsed `error` object, if the response carried one.
   * @param rawBody - The raw response text (quoted in the message when there was no `error` object).
   */
  constructor(status: number, body: PaddleErrorBody | undefined, rawBody: string) {
    const fields = (body?.errors ?? [])
      .map((entry) => [entry.field, entry.message].filter(Boolean).join(': '))
      .filter(Boolean)
      .join('; ')
    const detail =
      body?.detail ?? (rawBody.trim().slice(0, MAX_RAW_BODY_IN_MESSAGE) || 'no response body')
    super(
      `Paddle API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}${fields ? ` [${fields}]` : ''}`,
    )
    this.name = 'PaddleApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * Whether a value is a JSON object on the wire (not `null`, not an array).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Reads a string property.
 * @param value - The property value.
 * @returns The string, or `undefined` for any other type.
 */
const asString = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : undefined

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
 * Narrows a parsed error response to Paddle's
 * `{ error: { type, code, detail, documentation_url, errors }, meta: { request_id } }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the response carried no `error` object.
 */
const toErrorBody = (parsed: unknown): PaddleErrorBody | undefined => {
  if (!isRecord(parsed) || !isRecord(parsed.error)) return undefined
  const error = parsed.error
  const errors: PaddleErrorDetail[] = Array.isArray(error.errors)
    ? error.errors.filter(isRecord).map((entry) => ({
        field: asString(entry.field),
        message: asString(entry.message),
      }))
    : []

  return {
    type: asString(error.type),
    code: asString(error.code),
    detail: asString(error.detail),
    documentation_url: asString(error.documentation_url),
    ...(errors.length > 0 ? { errors } : {}),
    request_id: isRecord(parsed.meta) ? asString(parsed.meta.request_id) : undefined,
  }
}

/**
 * Resolves which Paddle account the bond talks to, on every call.
 *
 * `PADDLE_ENVIRONMENT` wins when set (`sandbox`, `production`, or `live` as an
 * alias of production). When it is unset the API key decides — Paddle prefixes
 * sandbox keys with `pdl_sdbx_` — and anything else is production.
 *
 * @returns The environment.
 * @throws {Error} When `PADDLE_ENVIRONMENT` holds an unknown value, or names a different environment than the API key belongs to. A sandbox key never works against the production host (or the reverse), so this fails before the request with the fix in the message instead of as an opaque Paddle 403.
 */
export const resolveEnvironment = (): PaddleEnvironment => {
  const raw = process.env.PADDLE_ENVIRONMENT?.trim().toLowerCase()
  const apiKey = process.env.PADDLE_API_KEY?.trim() ?? ''
  const keyEnvironment: PaddleEnvironment | undefined = apiKey.startsWith('pdl_sdbx_')
    ? 'sandbox'
    : apiKey.startsWith('pdl_live_')
      ? 'production'
      : undefined

  if (!raw) return keyEnvironment ?? 'production'

  let explicit: PaddleEnvironment
  if (raw === 'sandbox') {
    explicit = 'sandbox'
  } else if (raw === 'production' || raw === 'live') {
    explicit = 'production'
  } else {
    throw new Error(
      `PADDLE_ENVIRONMENT must be "sandbox" or "production", but it is set to "${raw}". Fix the value, or unset it to follow the API key.`,
    )
  }

  if (keyEnvironment && keyEnvironment !== explicit) {
    throw new Error(
      `PADDLE_ENVIRONMENT is "${explicit}" but PADDLE_API_KEY is a ${keyEnvironment} key. Paddle's sandbox and production are separate accounts: use the API key (and webhook secret) of the ${explicit} account, or set PADDLE_ENVIRONMENT=${keyEnvironment}.`,
    )
  }

  return explicit
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 *
 * `PADDLE_BASE_URL` wins outright; otherwise {@link resolveEnvironment} picks
 * between {@link PADDLE_DEFAULT_BASE_URL} and {@link PADDLE_SANDBOX_BASE_URL}.
 *
 * @returns The base URL without a trailing slash.
 * @throws {Error} When no override is set and `PADDLE_ENVIRONMENT` is invalid (see {@link resolveEnvironment}).
 */
export const getBaseUrl = (): string => {
  const override = process.env.PADDLE_BASE_URL?.trim()
  if (override) return override.replace(/\/+$/, '')
  return resolveEnvironment() === 'sandbox' ? PADDLE_SANDBOX_BASE_URL : PADDLE_DEFAULT_BASE_URL
}

/**
 * Checks that a value destined for a URL path is a usable identifier. An empty
 * id would silently turn `GET /subscriptions/{id}` into the LIST endpoint.
 * @param value - The identifier.
 * @param name - What the identifier is, for the error message.
 * @returns The identifier, percent-encoded for a path segment.
 * @throws {TypeError} When the value is not a non-empty string.
 */
const pathId = (value: string, name: string): string => {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`Paddle ${name} is required`)
  }
  return encodeURIComponent(value.trim())
}

/**
 * Sends one request to the Paddle API and returns the `data` of its response.
 *
 * Environment is read INSIDE the call — never at import time — so a
 * `PADDLE_API_KEY` / `PADDLE_BASE_URL` resolved into `process.env` after this
 * module is imported (a secrets bond resolving at startup) is the value used.
 *
 * @param operation - The operation name failures are reported under.
 * @param method - The HTTP method.
 * @param path - The path below the base URL, starting with `/`.
 * @param body - The JSON request body, for writes.
 * @param options - Per-request options.
 * @returns The response's `data` object.
 * @throws {Error} A tagged config-not-configured error when `PADDLE_API_KEY` is unset, a {@link PaddleApiError} for an unusable response, or the `fetch` error for a network failure or timeout.
 */
const paddleRequest = async <T>(
  operation: string,
  method: 'GET' | 'POST' | 'PATCH',
  path: string,
  body?: object,
  options: PaddleRequestOptions = {},
): Promise<T> => {
  const apiKey = process.env.PADDLE_API_KEY?.trim()
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Paddle 401 from an unauthenticated request.
    throw configNotConfiguredError('PADDLE_API_KEY', 'Paddle payments')
  }

  // Resolved outside the try: a bad PADDLE_ENVIRONMENT is our configuration,
  // not a vendor failure, so it is not reported as one.
  const baseUrl = getBaseUrl()
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : PADDLE_REQUEST_TIMEOUT_MS

  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
        'Paddle-Version': PADDLE_API_VERSION,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })

    const text = await response.text()
    const parsed = parseJson(text)

    if (!response.ok) {
      throw new PaddleApiError(response.status, toErrorBody(parsed), text)
    }

    if (!isRecord(parsed) || !isRecord(parsed.data)) {
      throw new PaddleApiError(
        response.status,
        undefined,
        `expected a JSON object with a "data" object, got: ${text}`,
      )
    }

    return parsed.data as T
  } catch (error) {
    const isApiError = error instanceof PaddleApiError
    trackBondFailure({
      bond: BOND_NAME,
      operation,
      error: { name: isApiError ? `PaddleHttp${error.status}` : 'PaddleNetworkError' },
      ...(isApiError && error.code ? { detail: error.code } : {}),
    })
    throw error
  }
}

/**
 * Reads a subscription.
 *
 * @param subscriptionId - The Paddle subscription id (`sub_…`).
 * @param options - Per-request options.
 * @returns The subscription.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError} (404 `not_found` for an unknown id), or a network error.
 */
export const getSubscription = (
  subscriptionId: string,
  options: PaddleRequestOptions = {},
): Promise<PaddleSubscription> =>
  paddleRequest<PaddleSubscription>(
    'getSubscription',
    'GET',
    `/subscriptions/${pathId(subscriptionId, 'subscription id')}`,
    undefined,
    options,
  )

/**
 * Reads a transaction.
 *
 * @param transactionId - The Paddle transaction id (`txn_…`).
 * @param options - Per-request options.
 * @returns The transaction.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError} (404 `not_found` for an unknown id), or a network error.
 */
export const getTransaction = (
  transactionId: string,
  options: PaddleRequestOptions = {},
): Promise<PaddleTransaction> =>
  paddleRequest<PaddleTransaction>(
    'getTransaction',
    'GET',
    `/transactions/${pathId(transactionId, 'transaction id')}`,
    undefined,
    options,
  )

/**
 * Whether a transaction has been paid for a recurring price but Paddle has not
 * created its subscription yet.
 * @param transaction - The transaction.
 * @returns `true` while the transaction is `paid`, has no `subscription_id`, and bills a recurring price.
 */
const isAwaitingSubscription = (transaction: PaddleTransaction): boolean =>
  transaction.status === 'paid' &&
  !transaction.subscription_id &&
  (transaction.items ?? []).some(
    (item) => item.price?.billing_cycle !== null && item.price?.billing_cycle !== undefined,
  )

/**
 * Waits for a number of milliseconds.
 * @param ms - How long to wait.
 * @returns A promise that resolves after the wait.
 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })

/**
 * Reads a transaction, re-reading it a few times while it is `paid` but its
 * subscription does not exist yet.
 *
 * Paddle marks a transaction `paid` the moment the payment succeeds, which is
 * when Paddle.js fires `checkout.completed` in the browser — but it creates the
 * subscription only when the transaction reaches `completed`, usually a second
 * or two later. A verify call made straight from `checkout.completed` can
 * therefore see a paid transaction with no `subscription_id`.
 *
 * @param transactionId - The Paddle transaction id (`txn_…`).
 * @param options - How long to keep trying.
 * @param options.attempts - Total number of reads. Defaults to {@link TRANSACTION_SETTLE_ATTEMPTS}.
 * @param options.delayMs - Wait between reads, in milliseconds. Defaults to {@link TRANSACTION_SETTLE_DELAY_MS}.
 * @returns The transaction as last read — check `subscription_id` yourself; it can still be missing.
 * @throws {Error} The same errors as {@link getTransaction}.
 */
export const getSettledTransaction = async (
  transactionId: string,
  options: { attempts?: number; delayMs?: number } = {},
): Promise<PaddleTransaction> => {
  const attempts =
    typeof options.attempts === 'number' && options.attempts >= 1
      ? Math.floor(options.attempts)
      : TRANSACTION_SETTLE_ATTEMPTS
  const delayMs =
    typeof options.delayMs === 'number' && options.delayMs >= 0
      ? options.delayMs
      : TRANSACTION_SETTLE_DELAY_MS

  let transaction = await getTransaction(transactionId)
  for (let attempt = 1; attempt < attempts && isAwaitingSubscription(transaction); attempt += 1) {
    await sleep(delayMs)
    transaction = await getTransaction(transactionId)
  }
  return transaction
}

/**
 * Changes a subscription's items (plan and/or quantity).
 *
 * @param subscriptionId - The Paddle subscription id (`sub_…`).
 * @param update - The complete new item list and how to bill for the change. Items left out of the list are REMOVED from the subscription.
 * @returns The updated subscription.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError} (e.g. `subscription_locked_pending_changes` while a cancel or pause is scheduled, `subscription_update_when_past_due`, or a declined payment), or a network error.
 */
export const updateSubscription = (
  subscriptionId: string,
  update: PaddleSubscriptionUpdateRequest,
): Promise<PaddleSubscription> =>
  paddleRequest<PaddleSubscription>(
    'updateSubscription',
    'PATCH',
    `/subscriptions/${pathId(subscriptionId, 'subscription id')}`,
    update,
  )

/**
 * Removes a subscription's scheduled change — for example, undoes a
 * cancellation that has not taken effect yet.
 *
 * @param subscriptionId - The Paddle subscription id (`sub_…`).
 * @returns The updated subscription.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError}, or a network error.
 */
export const removeScheduledChange = (subscriptionId: string): Promise<PaddleSubscription> =>
  paddleRequest<PaddleSubscription>(
    'removeScheduledChange',
    'PATCH',
    `/subscriptions/${pathId(subscriptionId, 'subscription id')}`,
    { scheduled_change: null },
  )

/**
 * Cancels a subscription.
 *
 * @param subscriptionId - The Paddle subscription id (`sub_…`).
 * @param effectiveFrom - `next_billing_period` (the default) keeps the subscription `active` until the period the customer paid for ends and records a scheduled change; `immediately` ends it now. A paused subscription can only be canceled `immediately`. A canceled subscription cannot be brought back.
 * @returns The updated subscription.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError} (e.g. `subscription_locked_pending_changes` when a cancellation is already scheduled), or a network error.
 */
export const cancelSubscription = (
  subscriptionId: string,
  effectiveFrom: PaddleEffectiveFrom = 'next_billing_period',
): Promise<PaddleSubscription> =>
  paddleRequest<PaddleSubscription>(
    'cancelSubscription',
    'POST',
    `/subscriptions/${pathId(subscriptionId, 'subscription id')}/cancel`,
    { effective_from: effectiveFrom },
  )

/**
 * Creates a transaction — the server-side start of a Paddle checkout.
 *
 * The returned transaction's `checkout.url` is your default payment link with
 * `?_ptxn=<transaction id>` appended. That page must load Paddle.js, which opens
 * the checkout for the transaction.
 *
 * @param request - The items to bill, plus the optional customer and custom data.
 * @returns The created transaction.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError} (`transaction_default_checkout_url_not_set` until a default payment link is set in Paddle → Checkout → Checkout settings), or a network error.
 */
export const createTransaction = (
  request: PaddleTransactionCreateRequest,
): Promise<PaddleTransaction> =>
  paddleRequest<PaddleTransaction>('createTransaction', 'POST', '/transactions', request)

/**
 * Creates a customer portal session: authenticated links into Paddle's hosted
 * portal, where the customer manages payment methods, cancels and downloads
 * invoices.
 *
 * @param customerId - The Paddle customer id (`ctm_…`).
 * @param subscriptionIds - Subscriptions (`sub_…`, at most 25) to also get cancel and update-payment-method deep links for.
 * @returns The portal session. `urls.general.overview` is the portal home.
 * @throws {Error} A tagged config-not-configured error, a {@link PaddleApiError}, or a network error.
 */
export const createPortalSession = (
  customerId: string,
  subscriptionIds: string[] = [],
): Promise<PaddlePortalSession> =>
  paddleRequest<PaddlePortalSession>(
    'createPortalSession',
    'POST',
    `/customers/${pathId(customerId, 'customer id')}/portal-sessions`,
    subscriptionIds.length > 0 ? { subscription_ids: subscriptionIds } : {},
  )

/**
 * Maps a Paddle subscription status to molecule's normalized status.
 *
 * @param status - The Paddle status.
 * @returns The normalized status; `unknown` for a missing or unrecognized value.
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
    case 'canceled':
      return 'canceled'
    default:
      return 'unknown'
  }
}

/**
 * Picks the subscription item that represents the customer's plan.
 *
 * @param subscription - The Paddle subscription.
 * @param preferred - A price id (`pri_…`) or product id (`pro_…`) to look for first.
 * @returns The item billing `preferred` when there is one, otherwise the first item; `undefined` when the subscription has no items.
 */
export const getPlanItem = (
  subscription: PaddleSubscription,
  preferred?: string,
): PaddleSubscriptionItem | undefined => {
  const items = Array.isArray(subscription.items) ? subscription.items : []
  if (preferred) {
    const match = items.find(
      (item) => item.price?.id === preferred || item.price?.product_id === preferred,
    )
    if (match) return match
  }
  return items[0]
}

/**
 * Parses an RFC 3339 timestamp.
 * @param value - The timestamp.
 * @returns Milliseconds since the epoch, or `undefined` when the value is missing or not a date.
 */
const parseTimestamp = (value: string | null | undefined): number | undefined => {
  if (typeof value !== 'string' || !value) return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * When the period the customer has paid for ends.
 *
 * @param subscription - The Paddle subscription.
 * @returns Milliseconds since the epoch — the end of `current_billing_period`, else `next_billed_at` — or `undefined` when the subscription has neither (paused and canceled subscriptions).
 */
export const getCurrentPeriodEnd = (subscription: PaddleSubscription): number | undefined =>
  parseTimestamp(subscription.current_billing_period?.ends_at) ??
  parseTimestamp(subscription.next_billed_at)

/**
 * Whether a subscription will renew at the end of its current period.
 *
 * @param subscription - The Paddle subscription.
 * @returns `true` for an `active` or `trialing` subscription with no cancellation or pause scheduled.
 */
export const willSubscriptionRenew = (subscription: PaddleSubscription): boolean => {
  if (subscription.status !== 'active' && subscription.status !== 'trialing') return false
  const action = subscription.scheduled_change?.action
  return action !== 'cancel' && action !== 'pause'
}

/**
 * Converts a Paddle subscription into molecule's normalized subscription.
 *
 * @param subscription - The Paddle subscription.
 * @returns The normalized subscription. `productId` is the plan item's Paddle product id (`pro_…`), falling back to its price id.
 */
export const normalizeSubscription = (subscription: PaddleSubscription): NormalizedSubscription => {
  const status = normalizeSubscriptionStatus(subscription.status)
  const price = getPlanItem(subscription)?.price

  return {
    provider: 'paddle',
    subscriptionId: subscription.id ?? '',
    productId: price?.product_id ?? price?.id ?? '',
    status,
    isActive: isActiveStatus(status),
    currentPeriodStart: parseTimestamp(subscription.current_billing_period?.starts_at),
    currentPeriodEnd: getCurrentPeriodEnd(subscription),
    willRenew: willSubscriptionRenew(subscription),
    canceledAt: parseTimestamp(subscription.canceled_at),
    rawData: subscription,
  }
}
