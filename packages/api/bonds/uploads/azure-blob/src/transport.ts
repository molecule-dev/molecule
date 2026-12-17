/**
 * Azure Blob Storage HTTP plumbing — the signed `fetch` every request of this bond goes through,
 * the vendor error types, and the failure telemetry at the vendor boundary.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import { AZURE_STORAGE_API_VERSION, signSharedKey } from './signing.js'
import type { AzureBlobErrorBody, AzureStorageCredentials } from './types.js'

/** The telemetry id of this bond (`@molecule/api-` scope removed). */
export const AZURE_BLOB_BOND_ID = 'uploads-azure-blob'

/**
 * A non-2xx response from Azure Blob Storage.
 *
 * `status` is the HTTP status, `code` is Azure's machine-readable error code (the
 * `x-ms-error-code` header, e.g. `ContainerNotFound`, `AuthenticationFailed`,
 * `AuthorizationPermissionMismatch`) and `body` holds the code and message Azure sent.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: the status describes OUR request to
 * Azure (a 403 is a wrong account key, a 404 a missing container), not the caller's request to
 * the app, so the API middleware must fall through to its generic 500 rather than echo it.
 */
export class AzureBlobApiError extends Error {
  /** HTTP status of the Azure response. */
  readonly status: number
  /** Azure's error code, when present. */
  readonly code: string | undefined
  /** The error code and message Azure sent, when it sent either. */
  readonly body: AzureBlobErrorBody | undefined

  /**
   * Builds the error from a non-2xx Azure response.
   * @param status - HTTP status of the response.
   * @param body - Azure's error code and message, if it sent any.
   * @param rawBody - The raw response text (used in the message when it held no XML error).
   */
  constructor(status: number, body: AzureBlobErrorBody | undefined, rawBody: string) {
    const detail =
      body?.message?.split('\n')[0]?.trim() || rawBody.trim().slice(0, 300) || 'no response body'
    super(`Azure Blob Storage error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'AzureBlobApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * Azure did not send response headers within the request timeout (`requestTimeoutMs`).
 */
export class AzureBlobTimeoutError extends Error {
  /** The timeout that elapsed, in milliseconds. */
  readonly timeoutMs: number

  /**
   * Builds the error for an elapsed timeout.
   * @param timeoutMs - The timeout that elapsed, in milliseconds.
   */
  constructor(timeoutMs: number) {
    super(`Azure Blob Storage did not answer within ${timeoutMs} ms.`)
    this.name = 'AzureBlobTimeoutError'
    this.timeoutMs = timeoutMs
  }
}

/**
 * One request to the Blob service.
 */
export interface AzureBlobRequest {
  /** What the bond was doing, for failure telemetry (`upload`, `get`, `delete`, …). */
  operation: string
  /** HTTP method. */
  method: 'GET' | 'HEAD' | 'PUT' | 'DELETE'
  /** The full request URL. */
  url: URL
  /** Extra headers, names in lower case (`x-ms-date`, `x-ms-version` and `authorization` are added). */
  headers?: Record<string, string>
  /** The request body. */
  body?: Buffer
  /** The caller's cancellation (an aborted upload). A cancelled request is never reported as a failure. */
  signal?: AbortSignal
}

/**
 * What every request of one store is sent with.
 */
export interface AzureBlobTransportOptions {
  /** The account name and key requests are signed with. */
  credentials: AzureStorageCredentials
  /** Milliseconds to wait for the response headers. */
  requestTimeoutMs: number
}

/**
 * The `code` of a thrown value's `cause` (Node's network errors: `ECONNREFUSED`, `ENOTFOUND`, …).
 * @param error - The thrown value.
 * @returns The code, when there is one.
 */
function causeCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('cause' in error)) return undefined
  const cause = error.cause
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    return typeof cause.code === 'string' ? cause.code : undefined
  }
  return undefined
}

/**
 * Replaces the five predefined XML entities with their characters.
 * @param text - XML text content.
 * @returns The decoded text.
 */
function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/**
 * Reads Azure's XML error body (`<Error><Code>…</Code><Message>…</Message></Error>`).
 * @param text - The raw response text.
 * @returns The code and message it holds (each `undefined` when absent).
 */
export function parseAzureErrorBody(text: string): AzureBlobErrorBody {
  const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1]
  const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1]
  return {
    ...(code ? { code: decodeXmlText(code).trim() } : {}),
    ...(message ? { message: decodeXmlText(message).trim() } : {}),
  }
}

/**
 * Sends one signed request: adds `x-ms-date`, `x-ms-version` and the SharedKey `Authorization`
 * header, refuses redirects (`redirect: 'error'`), and aborts when no response headers arrive
 * within the timeout. The response is returned whatever its status; a network failure or timeout
 * is reported to `trackBondFailure` and thrown, while a caller's cancellation is thrown as its
 * own reason and never reported.
 * @param options - The store's credentials and timeout.
 * @param request - The request.
 * @returns The response (any status).
 * @throws {AzureBlobTimeoutError} When no response headers arrive in time.
 */
export async function azureFetch(
  options: AzureBlobTransportOptions,
  request: AzureBlobRequest,
): Promise<Response> {
  const headers: Record<string, string> = {
    'x-ms-date': new Date().toUTCString(),
    'x-ms-version': AZURE_STORAGE_API_VERSION,
    ...request.headers,
  }
  headers.authorization = signSharedKey(options.credentials, {
    method: request.method,
    url: request.url,
    headers,
    contentLength: request.body?.length ?? 0,
  })

  const controller = new AbortController()
  const timeoutError = new AzureBlobTimeoutError(options.requestTimeoutMs)
  const timer = setTimeout(() => controller.abort(timeoutError), options.requestTimeoutMs)
  const forwardAbort = (): void => controller.abort(request.signal?.reason)
  request.signal?.addEventListener('abort', forwardAbort, { once: true })
  if (request.signal?.aborted) forwardAbort()

  try {
    return await fetch(request.url, {
      method: request.method,
      headers,
      ...(request.body ? { body: new Uint8Array(request.body) } : {}),
      redirect: 'error',
      signal: controller.signal,
    })
  } catch (error) {
    if (request.signal?.aborted) throw request.signal.reason
    if (controller.signal.reason === timeoutError) {
      trackBondFailure({
        bond: AZURE_BLOB_BOND_ID,
        operation: request.operation,
        error: { name: 'AzureBlobTimeoutError' },
      })
      throw timeoutError
    }
    const code = causeCode(error)
    trackBondFailure({
      bond: AZURE_BLOB_BOND_ID,
      operation: request.operation,
      error: { name: 'AzureBlobNetworkError' },
      ...(code ? { detail: code } : {}),
    })
    throw error
  } finally {
    clearTimeout(timer)
    request.signal?.removeEventListener('abort', forwardAbort)
  }
}

/**
 * Turns a non-2xx response into an {@link AzureBlobApiError} and reports it to
 * `trackBondFailure` (error name `AzureBlobHttp<status>`, Azure's error code as the detail).
 * @param operation - What the bond was doing.
 * @param response - The non-2xx response; its body is consumed.
 * @returns The error to throw.
 */
export async function azureApiError(
  operation: string,
  response: Response,
): Promise<AzureBlobApiError> {
  let text = ''
  try {
    text = await response.text()
  } catch (_error) {
    // The body could not be read (connection dropped): the status and header still describe it.
  }
  const parsed = parseAzureErrorBody(text)
  const code = response.headers.get('x-ms-error-code') || parsed.code
  const body: AzureBlobErrorBody | undefined =
    code || parsed.message
      ? { ...(code ? { code } : {}), ...(parsed.message ? { message: parsed.message } : {}) }
      : undefined
  const error = new AzureBlobApiError(response.status, body, text)
  trackBondFailure({
    bond: AZURE_BLOB_BOND_ID,
    operation,
    error: { name: `AzureBlobHttp${response.status}` },
    ...(code ? { detail: code } : {}),
  })
  return error
}

/**
 * Releases a response body the bond does not read, so its connection returns to the pool.
 * @param response - The response.
 */
export async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel()
  } catch (_error) {
    // Intentional noop — the body is unwanted, and a body that fails to cancel is already gone.
  }
}
