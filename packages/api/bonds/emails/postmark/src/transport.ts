/**
 * Postmark HTTP client — a thin `fetch` wrapper around `POST /email`.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type {
  PostmarkClient,
  PostmarkErrorBody,
  PostmarkSendRequest,
  PostmarkSendResponse,
} from './types.js'

/** Postmark's REST API base URL. Override with `POSTMARK_BASE_URL`. */
export const POSTMARK_DEFAULT_BASE_URL = 'https://api.postmarkapp.com'

/**
 * A request the Postmark API refused: a non-2xx response, or a 2xx response
 * whose body carries a non-zero `ErrorCode`.
 *
 * `status` is the HTTP status, `code` is Postmark's numeric `ErrorCode` (e.g.
 * `10` bad token, `300` invalid request, `406` inactive recipient, `1235`
 * unknown message stream) when the body carried one, and `body` is the parsed
 * error body. Deliberately NOT tagged with `statusCode` / `errorKey`:
 * Postmark's status describes OUR request to Postmark (a 401 is a bad token, a
 * 422 an unconfirmed sender), not the caller's request to the app, so the API
 * middleware must fall through to its generic 500 rather than echo it.
 */
export class PostmarkApiError extends Error {
  /** HTTP status of the Postmark response. */
  readonly status: number
  /** Postmark's `ErrorCode` from the body, when present. */
  readonly code: number | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: PostmarkErrorBody | undefined

  /**
   * Builds the error from a refused Postmark response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: PostmarkErrorBody | undefined, rawBody: string) {
    const detail = body?.Message ?? (rawBody.trim() || 'no response body')
    const code = body?.ErrorCode
    super(
      `Postmark API error ${status}${code === undefined ? '' : ` (ErrorCode ${code})`}: ${detail}`,
    )
    this.name = 'PostmarkApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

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
 * Narrows a parsed response to Postmark's `{ ErrorCode, Message }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): PostmarkErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    ErrorCode:
      typeof parsed.ErrorCode === 'number' && Number.isInteger(parsed.ErrorCode)
        ? parsed.ErrorCode
        : undefined,
    Message: typeof parsed.Message === 'string' ? parsed.Message : undefined,
  }
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.POSTMARK_BASE_URL || POSTMARK_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Resolves the message stream for one send: the request's own `MessageStream`
 * when it names one, otherwise `POSTMARK_MESSAGE_STREAM` (read on each call).
 * @param requested - The request's `MessageStream`, if any.
 * @returns The stream ID, or `undefined` to let Postmark use its default `outbound` stream.
 */
const resolveMessageStream = (requested: string | undefined): string | undefined =>
  requested?.trim() || process.env.POSTMARK_MESSAGE_STREAM?.trim() || undefined

/**
 * The shared client. Environment is read INSIDE `send()` — never at import
 * time — so a `POSTMARK_SERVER_TOKEN` / `POSTMARK_MESSAGE_STREAM` /
 * `POSTMARK_BASE_URL` resolved into `process.env` after this module is
 * imported (a secrets bond resolving at startup) is the value used on the
 * next send.
 */
async function sendRequest(request: PostmarkSendRequest): Promise<PostmarkSendResponse> {
  const serverToken = process.env.POSTMARK_SERVER_TOKEN
  if (!serverToken) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Postmark 401 from an unauthenticated request.
    throw configNotConfiguredError('POSTMARK_SERVER_TOKEN', 'email sending')
  }

  const headerValues = [
    request.From,
    request.To,
    request.Cc,
    request.Bcc,
    request.ReplyTo,
    request.Subject,
    ...(request.Headers ?? []).flatMap((header) => [header.Name, header.Value]),
  ]
  if (headerValues.some((value) => value && /[\r\n]/.test(value))) {
    throw new TypeError('Email addresses, subjects and custom headers must fit on one line')
  }
  // JSON.stringify drops an undefined MessageStream, so Postmark applies its default.
  const body: PostmarkSendRequest = {
    ...request,
    MessageStream: resolveMessageStream(request.MessageStream),
  }
  const response = await fetch(`${resolveBaseUrl()}/email`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Postmark-Server-Token': serverToken,
    },
    body: JSON.stringify(body),
  })

  const text = await response.text()
  const parsed = parseJson(text)
  const errorBody = toErrorBody(parsed)

  // Postmark marks success with `ErrorCode: 0`. A non-zero code is a refused
  // message whatever the HTTP status, so it is never reported as accepted.
  if (!response.ok || (errorBody?.ErrorCode !== undefined && errorBody.ErrorCode !== 0)) {
    throw new PostmarkApiError(response.status, errorBody, text)
  }

  return {
    status: response.status,
    id: isRecord(parsed) && typeof parsed.MessageID === 'string' ? parsed.MessageID : undefined,
  }
}

/**
 * The class-stable telemetry name for a failed send. Postmark answers almost
 * every refusal with HTTP 422, so its `ErrorCode` is what tells an inactive
 * recipient (406) from an unknown message stream (1235). Never the error's
 * message: Postmark's can quote recipient addresses.
 * @param error - The thrown value.
 * @returns The failure class name.
 */
const failureName = (error: unknown): string => {
  if (!(error instanceof PostmarkApiError)) return 'PostmarkError'
  return `PostmarkHttp${error.status}${error.code === undefined ? '' : `Code${error.code}`}`
}

const client: PostmarkClient = {
  async send(request) {
    try {
      return await sendRequest(request)
    } catch (error) {
      trackBondFailure({
        bond: 'emails-postmark',
        operation: 'send',
        error: { name: failureName(error) },
      })
      throw error
    }
  },
}

/**
 * Returns the Postmark HTTP client. Nothing is configured up front: the server
 * token, message stream and base URL are read from the environment on every
 * `send()`.
 *
 * @returns The Postmark client.
 */
export const getClient = (): PostmarkClient => client
