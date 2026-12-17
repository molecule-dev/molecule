/**
 * Brevo HTTP client — a thin `fetch` wrapper around `POST /smtp/email`.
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
  BrevoAddress,
  BrevoClient,
  BrevoErrorBody,
  BrevoSendRequest,
  BrevoSendResponse,
} from './types.js'

/** Brevo's REST API v3 base URL. Override with `BREVO_BASE_URL`. */
export const BREVO_DEFAULT_BASE_URL = 'https://api.brevo.com/v3'

/**
 * A non-2xx response from the Brevo API.
 *
 * `status` is the HTTP status, `code` is Brevo's machine-readable error `code`
 * (e.g. `invalid_parameter`, `unauthorized`, `not_enough_credits`,
 * `permission_denied`) when the body carried one, and `body` is the parsed
 * error body. Deliberately NOT tagged with `statusCode` / `errorKey`: Brevo's
 * status describes OUR request to Brevo (a 401 is a bad key or an unauthorized
 * IP, a 402 an exhausted credit balance), not the caller's request to the app,
 * so the API middleware must fall through to its generic 500 rather than echo
 * it.
 */
export class BrevoApiError extends Error {
  /** HTTP status of the Brevo response. */
  readonly status: number
  /** Brevo's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was JSON. */
  readonly body: BrevoErrorBody | undefined

  /**
   * Builds the error from a non-2xx Brevo response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was JSON.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: BrevoErrorBody | undefined, rawBody: string) {
    const detail = body?.message ?? (rawBody.trim() || 'no response body')
    super(`Brevo API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'BrevoApiError'
    this.status = status
    this.code = body?.code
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
 * Narrows a parsed error response to Brevo's `{ code, message }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): BrevoErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
    message: typeof parsed.message === 'string' ? parsed.message : undefined,
  }
}

/**
 * Resolves the API base URL from the environment on each call (late secrets
 * resolution is honored), trimming any trailing slash.
 * @returns The base URL without a trailing slash.
 */
const resolveBaseUrl = (): string =>
  (process.env.BREVO_BASE_URL || BREVO_DEFAULT_BASE_URL).replace(/\/+$/, '')

/**
 * Lists every address field of a request as strings (emails and display names).
 * @param addresses - The request's address objects.
 * @returns The emails and names, in order.
 */
const addressParts = (addresses: (BrevoAddress | undefined)[]): (string | undefined)[] =>
  addresses.flatMap((address) => (address ? [address.email, address.name] : []))

/**
 * Sends one request. Environment is read INSIDE this call — never at import
 * time — so a `BREVO_API_KEY` / `BREVO_BASE_URL` resolved into `process.env`
 * after this module is imported (a secrets bond resolving at startup) is the
 * value used on the next send.
 * @param request - The Brevo request body.
 * @returns The HTTP status and the message id.
 * @throws {Error} A tagged config-missing error (503 / `config.notConfigured`) naming `BREVO_API_KEY`.
 * @throws {TypeError} When an address, display name or the subject spans more than one line.
 * @throws {BrevoApiError} When Brevo answers with a non-2xx status.
 */
async function sendRequest(request: BrevoSendRequest): Promise<BrevoSendResponse> {
  const apiKey = process.env.BREVO_API_KEY
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque Brevo 401 from an unauthenticated request.
    throw configNotConfiguredError('BREVO_API_KEY', 'email sending')
  }

  const headerValues = [
    ...addressParts([
      request.sender,
      ...request.to,
      ...(request.cc ?? []),
      ...(request.bcc ?? []),
      request.replyTo,
    ]),
    request.subject,
  ]
  if (headerValues.some((value) => value && /[\r\n]/.test(value))) {
    throw new TypeError('Email addresses, display names and subjects must fit on one line')
  }
  const response = await fetch(`${resolveBaseUrl()}/smtp/email`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'api-key': apiKey,
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(request),
  })

  const text = await response.text()
  const parsed = parseJson(text)

  if (!response.ok) {
    throw new BrevoApiError(response.status, toErrorBody(parsed), text)
  }

  return {
    status: response.status,
    id: isRecord(parsed) && typeof parsed.messageId === 'string' ? parsed.messageId : undefined,
  }
}

const client: BrevoClient = {
  async send(request) {
    try {
      return await sendRequest(request)
    } catch (error) {
      const name = error instanceof BrevoApiError ? `BrevoHttp${error.status}` : 'BrevoError'
      trackBondFailure({ bond: 'emails-brevo', operation: 'send', error: { name } })
      throw error
    }
  },
}

/**
 * Returns the Brevo HTTP client. Nothing is configured up front: the API key
 * and base URL are read from the environment on every `send()`.
 *
 * @returns The Brevo client.
 */
export const getClient = (): BrevoClient => client
