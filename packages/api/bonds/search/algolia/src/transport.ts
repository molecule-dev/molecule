/**
 * Algolia HTTP client — a thin `fetch` wrapper around the Search REST API v1.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when transport.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'
import { configNotConfiguredError } from '@molecule/api-secrets'

import type { AlgoliaErrorBody, AlgoliaOptions, AlgoliaRequest } from './types.js'

/**
 * Algolia's default base URL for reads (search, record and task lookups).
 * `{appId}` stands for the application ID. Override with `ALGOLIA_BASE_URL`.
 */
export const ALGOLIA_DEFAULT_READ_BASE_URL = 'https://{appId}-dsn.algolia.net'

/**
 * Algolia's default base URL for writes (records, settings, index deletion).
 * `{appId}` stands for the application ID. Override with `ALGOLIA_BASE_URL`.
 */
export const ALGOLIA_DEFAULT_WRITE_BASE_URL = 'https://{appId}.algolia.net'

/** How long one HTTP request may take before it is aborted, in milliseconds. */
export const ALGOLIA_DEFAULT_REQUEST_TIMEOUT_MS = 30_000

/** How long to wait for Algolia to publish a write task, in milliseconds. */
export const ALGOLIA_DEFAULT_TASK_TIMEOUT_MS = 30_000

/** This bond's id in `bond.failure` telemetry. */
const BOND = 'search-algolia'

/**
 * A non-2xx response from the Algolia API.
 *
 * `status` is the HTTP status, `code` is a machine-readable error code when
 * the body carried one (Algolia's Search API usually sends only `message` and
 * `status`), and `body` is the parsed error body. Deliberately NOT tagged with
 * `statusCode` / `errorKey`: Algolia's status describes OUR request to Algolia
 * (a 403 is a bad key or a missing ACL, a 404 an index that does not exist),
 * not the caller's request to the app, so the API middleware must fall through
 * to its generic 500 rather than echo it.
 */
export class AlgoliaApiError extends Error {
  /** HTTP status of the Algolia response. */
  readonly status: number
  /** Algolia's error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: AlgoliaErrorBody | undefined

  /**
   * Builds the error from a non-2xx Algolia response.
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body was not JSON).
   */
  constructor(status: number, body: AlgoliaErrorBody | undefined, rawBody: string) {
    const detail = body?.message ?? (rawBody.trim() || 'no response body')
    super(`Algolia API error ${status}${body?.code ? ` (${body.code})` : ''}: ${detail}`)
    this.name = 'AlgoliaApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * Whether a value is a JSON object on the wire (not an array, not `null`).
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
 * Narrows a parsed error response to Algolia's `{ message, status }` shape.
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): AlgoliaErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    ...(typeof parsed.message === 'string' ? { message: parsed.message } : {}),
    ...(typeof parsed.status === 'number' ? { status: parsed.status } : {}),
    ...(typeof parsed.code === 'string' ? { code: parsed.code } : {}),
  }
}

/** Where a request goes and how it authenticates. */
interface ResolvedConfig {
  appId: string
  apiKey: string
  readBaseUrl: string
  writeBaseUrl: string
}

/**
 * Resolves credentials and base URLs on each call, so a secret resolved into
 * `process.env` after this module is imported (a secrets bond resolving at
 * startup) is the value used on the next request.
 * @param options - Provider options, which take precedence over the environment.
 * @returns The credentials and the read and write base URLs, without trailing slashes.
 */
const resolveConfig = (options: AlgoliaOptions | undefined): ResolvedConfig => {
  const appId = options?.appId || process.env.ALGOLIA_APP_ID
  if (!appId) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque DNS failure on a host with no application ID.
    throw configNotConfiguredError('ALGOLIA_APP_ID', 'search')
  }
  const apiKey = options?.apiKey || process.env.ALGOLIA_API_KEY
  if (!apiKey) throw configNotConfiguredError('ALGOLIA_API_KEY', 'search')
  // The application ID becomes part of the host name, so anything but letters
  // and digits could send the API key to another host.
  if (!/^[A-Za-z0-9]+$/.test(appId)) {
    throw new Error('ALGOLIA_APP_ID is not an Algolia application ID (letters and digits only).')
  }

  const override = (options?.baseUrl || process.env.ALGOLIA_BASE_URL)?.replace(/\/+$/, '')
  return {
    appId,
    apiKey,
    readBaseUrl: override || ALGOLIA_DEFAULT_READ_BASE_URL.replace('{appId}', appId),
    writeBaseUrl: override || ALGOLIA_DEFAULT_WRITE_BASE_URL.replace('{appId}', appId),
  }
}

/**
 * Sends one request and reads its JSON response.
 * @param options - Provider options.
 * @param request - The request to send.
 * @returns The response body, or `undefined` for an allowed 404.
 */
async function send(
  options: AlgoliaOptions | undefined,
  request: AlgoliaRequest,
): Promise<Record<string, unknown> | undefined> {
  const config = resolveConfig(options)
  const hasBody = request.body !== undefined
  const response = await fetch(
    `${request.target === 'read' ? config.readBaseUrl : config.writeBaseUrl}${request.path}`,
    {
      method: request.method,
      // A redirect would carry the API key to whatever host it names.
      redirect: 'error',
      signal: AbortSignal.timeout(options?.requestTimeoutMs ?? ALGOLIA_DEFAULT_REQUEST_TIMEOUT_MS),
      headers: {
        'X-Algolia-Application-Id': config.appId,
        'X-Algolia-API-Key': config.apiKey,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(request.body) } : {}),
    },
  )

  const text = await response.text()
  const parsed = parseJson(text)

  if (response.status === 404 && request.allowNotFound) return undefined
  if (!response.ok) throw new AlgoliaApiError(response.status, toErrorBody(parsed), text)
  if (!isRecord(parsed)) throw new Error('Algolia returned a response that is not a JSON object.')
  return parsed
}

/**
 * Sends one request to Algolia's Search REST API with the application ID and
 * API key headers. Credentials and the base URL are read on EACH call, never at
 * import time. Every failure (a missing secret, a network error, a non-2xx
 * response) is reported with `trackBondFailure` and then thrown.
 *
 * @param options - Provider options, which take precedence over the environment.
 * @param request - The request to send.
 * @returns The JSON response body, or `undefined` when the response was a 404 and `request.allowNotFound` is set.
 * @throws {AlgoliaApiError} When Algolia answers with a non-2xx status.
 */
export async function algoliaRequest(
  options: AlgoliaOptions | undefined,
  request: AlgoliaRequest,
): Promise<Record<string, unknown> | undefined> {
  try {
    return await send(options, request)
  } catch (error) {
    const name = error instanceof AlgoliaApiError ? `AlgoliaHttp${error.status}` : 'AlgoliaError'
    trackBondFailure({ bond: BOND, operation: request.operation, error: { name } })
    throw error
  }
}

/**
 * Waits until Algolia has published a write task, polling
 * `GET /1/indexes/{index}/task/{taskID}` with the backoff Algolia's own clients
 * use (200 ms more after each check, 5 s at most). Algolia applies writes
 * asynchronously: until the task is published, a search can still return the
 * old data.
 *
 * @param options - Provider options (`taskTimeoutMs` bounds the wait; `0` waits forever).
 * @param task - The task to wait for.
 * @param task.operation - The `SearchProvider` operation, recorded with failure telemetry.
 * @param task.indexName - The index the write went to.
 * @param task.taskID - The `taskID` of the write response. Anything but a number resolves at once.
 * @throws {Error} When the task is not published within the timeout. The write may still complete.
 */
export async function waitForAlgoliaTask(
  options: AlgoliaOptions | undefined,
  task: { operation: string; indexName: string; taskID: unknown },
): Promise<void> {
  if (typeof task.taskID !== 'number' || !Number.isFinite(task.taskID)) return
  const timeoutMs = options?.taskTimeoutMs ?? ALGOLIA_DEFAULT_TASK_TIMEOUT_MS
  const path = `/1/indexes/${encodeURIComponent(task.indexName)}/task/${task.taskID}`
  const startedAt = Date.now()

  for (let attempt = 1; ; attempt++) {
    const status = await algoliaRequest(options, {
      operation: task.operation,
      method: 'GET',
      target: 'read',
      path,
    })
    if (status?.status === 'published') return

    const delayMs = Math.min(attempt * 200, 5000)
    if (timeoutMs > 0 && Date.now() - startedAt + delayMs > timeoutMs) {
      trackBondFailure({
        bond: BOND,
        operation: task.operation,
        error: { name: 'AlgoliaTaskTimeout' },
      })
      throw new Error(
        `Algolia did not publish the write within ${timeoutMs} ms. It may still complete.`,
      )
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, delayMs)
    })
  }
}
