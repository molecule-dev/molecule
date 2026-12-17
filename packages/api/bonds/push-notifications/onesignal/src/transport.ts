/**
 * OneSignal HTTP client — a thin `fetch` wrapper around `POST /notifications`.
 *
 * @see https://documentation.onesignal.com/reference/push-notification
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the runtime
// registry is populated even when transport.js is imported directly (not
// through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import { OneSignalApiError, OneSignalNotSubscribedError } from './errors.js'
import type {
  OneSignalConfig,
  OneSignalErrorBody,
  OneSignalNotification,
  OneSignalSendResult,
} from './types.js'

/** OneSignal's REST API base URL. Override with `ONESIGNAL_BASE_URL`. */
export const ONESIGNAL_DEFAULT_BASE_URL = 'https://api.onesignal.com'

/** What a missing secret disables, as named in the config-missing error. */
const CAPABILITY = 'push notification delivery'

/** A successful (2xx) HTTP exchange, before OneSignal's body is interpreted. */
interface RawResponse {
  status: number
  headers: Record<string, string>
  text: string
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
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
 * Keeps the string entries of a JSON array.
 * @param value - Any parsed JSON value.
 * @returns Its string entries, or an empty list when it is not an array.
 */
const stringsOf = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []

/**
 * Normalizes OneSignal's error body. `errors` arrives as an array of strings, an array of
 * `{ code, title }` objects, or an object keyed by identifier type.
 * @param parsed - The parsed response body.
 * @returns The messages and first error code, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): OneSignalErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  const { errors } = parsed
  const messages: string[] = []
  let code: string | undefined
  if (Array.isArray(errors)) {
    for (const entry of errors) {
      if (typeof entry === 'string') {
        messages.push(entry)
      } else if (isRecord(entry)) {
        messages.push(typeof entry.title === 'string' ? entry.title : JSON.stringify(entry))
        if (code === undefined && typeof entry.code === 'string') code = entry.code
      }
    }
  } else if (typeof errors === 'string') {
    messages.push(errors)
  } else if (isRecord(errors)) {
    messages.push(JSON.stringify(errors))
  }
  return { errors: messages, code }
}

/**
 * Reads the `Retry-After` header as a number of seconds.
 * @param headers - The response headers.
 * @returns The seconds to wait, or `undefined` when the header is absent or not a number.
 */
const retryAfterOf = (headers: Headers): number | undefined => {
  const value = headers.get('retry-after')
  if (!value) return undefined
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
}

/**
 * Lists the recipients a request names, whichever targeting field it uses.
 * @param notification - The request body.
 * @returns The subscription IDs, external IDs or tokens it targets.
 */
const recipientsOf = (notification: OneSignalNotification): string[] =>
  notification.include_subscription_ids ??
  notification.include_aliases?.external_id ??
  notification.include_android_reg_ids ??
  notification.include_ios_tokens ??
  notification.include_chrome_web_reg_ids ??
  []

/**
 * POSTs one request to OneSignal. This is the vendor boundary: an HTTP error status or a
 * network failure is reported with `trackBondFailure` before it is rethrown. Telemetry
 * carries only a class name, never the response text (it can quote recipient IDs).
 *
 * @param url - The create-notification URL.
 * @param apiKey - The OneSignal App API key.
 * @param body - The JSON request body, `app_id` included.
 * @returns The status, headers and raw text of a 2xx response.
 * @throws {OneSignalApiError} On a non-2xx response.
 */
async function postNotification(
  url: string,
  apiKey: string,
  body: OneSignalNotification & { app_id: string },
): Promise<RawResponse> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Key ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) {
      throw new OneSignalApiError(
        response.status,
        toErrorBody(parseJson(text)),
        text,
        retryAfterOf(response.headers),
      )
    }
    const headers: Record<string, string> = {}
    response.headers.forEach((value, key) => {
      headers[key] = value
    })
    return { status: response.status, headers, text }
  } catch (error) {
    const name =
      error instanceof OneSignalApiError ? `OneSignalHttp${error.status}` : 'OneSignalNetworkError'
    trackBondFailure({ bond: 'push-notifications-onesignal', operation: 'send', error: { name } })
    throw error
  }
}

/**
 * Sends one create-notification request to OneSignal (`POST /notifications`,
 * `Authorization: Key <App API key>`) and interprets the answer.
 *
 * Credentials and the base URL are read INSIDE each call — from `config`, then from
 * `ONESIGNAL_APP_ID` / `ONESIGNAL_API_KEY` / `ONESIGNAL_BASE_URL` — so a secret resolved
 * into `process.env` after import is the one used. OneSignal answers HTTP 200 with an
 * empty `id` when it sent to nobody; that is thrown as `OneSignalNotSubscribedError`
 * (`statusCode: 410`), as is a request whose every subscription ID is reported unsubscribed.
 *
 * @param notification - The request body from `buildOneSignalNotification()`.
 * @param config - Optional credential and base URL overrides.
 * @returns The response, the notification ID and any skipped (unsubscribed) subscription IDs.
 * @throws {OneSignalApiError} On a non-2xx response.
 * @throws {OneSignalNotSubscribedError} When OneSignal sent the notification to nobody.
 */
export async function createNotification(
  notification: OneSignalNotification,
  config?: OneSignalConfig,
): Promise<OneSignalSendResult> {
  const appId = config?.appId || process.env.ONESIGNAL_APP_ID
  if (!appId) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque OneSignal 400/403 from an unauthenticated request.
    throw configNotConfiguredError('ONESIGNAL_APP_ID', CAPABILITY)
  }
  const apiKey = config?.apiKey || process.env.ONESIGNAL_API_KEY
  if (!apiKey) {
    throw configNotConfiguredError('ONESIGNAL_API_KEY', CAPABILITY)
  }
  const baseUrl = (
    config?.baseUrl ||
    process.env.ONESIGNAL_BASE_URL ||
    ONESIGNAL_DEFAULT_BASE_URL
  ).replace(/\/+$/, '')

  const { status, headers, text } = await postNotification(`${baseUrl}/notifications`, apiKey, {
    ...notification,
    app_id: appId,
  })

  const parsed = parseJson(text)
  const body = isRecord(parsed) ? parsed : {}
  const notificationId = typeof body.id === 'string' ? body.id : undefined
  const recipients = recipientsOf(notification)
  const reported =
    notification.include_subscription_ids && isRecord(body.errors)
      ? new Set(stringsOf(body.errors.invalid_player_ids))
      : new Set<string>()
  const unsubscribed =
    notificationId === '' ? recipients : recipients.filter((recipient) => reported.has(recipient))

  if (
    notificationId === '' ||
    (recipients.length > 0 && unsubscribed.length === recipients.length)
  ) {
    throw new OneSignalNotSubscribedError(unsubscribed, stringsOf(body.errors))
  }

  return { statusCode: status, headers, body: text, notificationId, unsubscribed }
}
