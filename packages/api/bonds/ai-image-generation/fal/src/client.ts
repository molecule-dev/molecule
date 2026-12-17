/**
 * fal.ai HTTP transport — a thin global-`fetch` client for fal's synchronous
 * run endpoint (`POST https://fal.run/<endpoint>`) and its queue
 * (`POST https://queue.fal.run/<endpoint>`, then status polls, the result
 * fetch and, on timeout, a cancel). Every setting is resolved on each call.
 *
 * Internal to the package: the provider methods are the public surface and
 * record failure telemetry around these calls.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import { configNotConfiguredError } from '@molecule/api-secrets'

import {
  FAL_DEFAULT_BASE_URL,
  FAL_DEFAULT_MAX_RETRIES,
  FAL_DEFAULT_POLL_INTERVAL_MS,
  FAL_DEFAULT_QUEUE_BASE_URL,
  FAL_DEFAULT_TIMEOUT_MS,
} from './defaults.js'
import { FalImageError } from './errors.js'
import type {
  FalErrorBody,
  FalImageGenerationConfig,
  FalRequestMode,
  FalValidationIssue,
} from './types.js'

const logger = getLogger()

/** A fal endpoint id: two or more `/`-separated segments of URL-safe characters. */
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/

/** Queue namespaces whose app id spans three segments (`workflows/<user>/<workflow>`). */
const NAMESPACED_APP_PREFIXES = new Set(['workflows', 'comfy'])

/** Longest single wait between retries, in milliseconds. */
const RETRY_DELAY_CAP_MS = 30_000

/** Time allowed for the best-effort cancel of a timed-out queue request. */
const CANCEL_TIMEOUT_MS = 5_000

/** Longest raw (non-JSON) error body quoted in an error message. */
const RAW_DETAIL_LIMIT = 300

/** Transport settings resolved for one call. */
interface FalTransport {
  apiKey: string
  baseUrl: string
  queueBaseUrl: string
  mode: FalRequestMode
  timeoutMs: number
  pollIntervalMs: number
  maxRetries: number
}

/** One HTTP exchange with fal. */
interface FalCall {
  method: 'GET' | 'POST'
  url: string
  body?: Record<string, unknown>
  /** Absolute `Date.now()` deadline for the whole provider call. */
  deadline: number
  /** The endpoint id, for messages. */
  model: string
  /** The queue request id, once assigned. */
  requestId?: string
}

/**
 * Whether a value is a plain JSON object.
 *
 * @param value - The parsed value.
 * @returns `true` for a non-null, non-array object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Trims a string setting, treating blank as unset.
 *
 * @param value - The raw setting.
 * @returns The trimmed value, or `undefined` when missing or blank.
 */
export const nonEmpty = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim()
  return trimmed ? trimmed : undefined
}

/**
 * Validates a fal endpoint id so it can be placed in a URL path as-is.
 *
 * @param model - The endpoint id, e.g. `fal-ai/flux/schnell`.
 * @returns The trimmed endpoint id.
 * @throws {TypeError} When the id is not `owner/app[/path…]` of URL-safe segments.
 */
export function assertModelId(model: string): string {
  const trimmed = model.trim()
  if (!MODEL_ID_PATTERN.test(trimmed)) {
    throw new TypeError(
      `"model" must be a fal endpoint id such as "fal-ai/flux/schnell" (got "${model}").`,
    )
  }
  return trimmed
}

/**
 * The queue app id of an endpoint: fal's status, result and cancel URLs use
 * only `owner/app` (a URL with the full endpoint path answers 405).
 *
 * @param model - A validated endpoint id.
 * @returns `owner/app`, or `namespace/owner/app` for workflow endpoints.
 */
function appIdOf(model: string): string {
  const segments = model.split('/')
  const length = NAMESPACED_APP_PREFIXES.has(segments[0] ?? '') ? 3 : 2
  return segments.slice(0, length).join('/')
}

/**
 * Normalizes a base URL setting and checks it is an absolute http(s) URL.
 *
 * @param raw - The configured value.
 * @param source - The setting name, for the error message.
 * @returns The URL without trailing slashes.
 * @throws {TypeError} When the value is not an absolute http(s) URL.
 */
function normalizeBaseUrl(raw: string, source: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  const parsed = URL.canParse(trimmed) ? new URL(trimmed) : undefined
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) {
    throw new TypeError(`${source} must be an absolute http(s) URL (got "${raw}").`)
  }
  return trimmed
}

/**
 * Validates an integer setting.
 *
 * @param name - The setting name, for the error message.
 * @param value - The configured value.
 * @param fallback - The default when unset.
 * @param min - The smallest allowed value.
 * @returns The setting.
 * @throws {RangeError} When the value is not an integer `>= min`.
 */
function integerSetting(
  name: string,
  value: number | undefined,
  fallback: number,
  min: number,
): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < min) {
    throw new RangeError(`"${name}" must be an integer >= ${min} (got ${value}).`)
  }
  return value
}

/**
 * Resolves the transport settings from config overrides and env vars, at call time.
 *
 * @param config - Provider configuration.
 * @returns The settings for this call.
 * @throws {Error} The tagged `config.notConfigured` error when no API key is set.
 */
function resolveTransport(config: FalImageGenerationConfig): FalTransport {
  const apiKey = nonEmpty(config.apiKey) ?? nonEmpty(process.env.FAL_KEY)
  if (!apiKey) {
    // Tagged config-missing error → clean 503 + 'config.notConfigured'
    // instead of an opaque fal 401 from an unauthenticated request.
    throw configNotConfiguredError('FAL_KEY', 'fal.ai image generation')
  }
  const configBaseUrl = nonEmpty(config.baseUrl)
  const baseOverride = configBaseUrl ?? nonEmpty(process.env.FAL_BASE_URL)
  const baseSource = configBaseUrl ? 'baseUrl' : 'FAL_BASE_URL'
  const configQueueBaseUrl = nonEmpty(config.queueBaseUrl)
  const mode: FalRequestMode = config.mode ?? 'sync'
  if (mode !== 'sync' && mode !== 'queue') {
    throw new TypeError(`"mode" must be 'sync' or 'queue' (got "${String(mode)}").`)
  }
  return {
    apiKey,
    baseUrl: normalizeBaseUrl(baseOverride ?? FAL_DEFAULT_BASE_URL, baseSource),
    queueBaseUrl: normalizeBaseUrl(
      configQueueBaseUrl ?? baseOverride ?? FAL_DEFAULT_QUEUE_BASE_URL,
      configQueueBaseUrl ? 'queueBaseUrl' : baseSource,
    ),
    mode,
    timeoutMs: integerSetting('timeoutMs', config.timeoutMs, FAL_DEFAULT_TIMEOUT_MS, 1),
    pollIntervalMs: integerSetting(
      'pollIntervalMs',
      config.pollIntervalMs,
      FAL_DEFAULT_POLL_INTERVAL_MS,
      0,
    ),
    maxRetries: integerSetting('maxRetries', config.maxRetries, FAL_DEFAULT_MAX_RETRIES, 0),
  }
}

/**
 * Parses a response body as JSON, tolerating an empty or non-JSON body.
 *
 * @param text - The raw response text.
 * @returns The parsed value, or `undefined` when the body is empty or not JSON.
 */
function parseJson(text: string): unknown {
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
 * Narrows one entry of a 422 `detail` array, dropping any echoed input value.
 *
 * @param value - The raw entry.
 * @returns The issue, or `undefined` when the entry is not an object.
 */
function toIssue(value: unknown): FalValidationIssue | undefined {
  if (!isRecord(value)) return undefined
  const issue: FalValidationIssue = {}
  if (Array.isArray(value.loc)) {
    issue.loc = value.loc.filter(
      (part): part is string | number => typeof part === 'string' || typeof part === 'number',
    )
  }
  if (typeof value.msg === 'string') issue.msg = value.msg
  if (typeof value.type === 'string') issue.type = value.type
  return issue
}

/**
 * Narrows a parsed error response to fal's documented error fields.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
function toErrorBody(parsed: unknown): FalErrorBody | undefined {
  if (!isRecord(parsed)) return undefined
  const body: FalErrorBody = {}
  if (typeof parsed.detail === 'string') {
    body.detail = parsed.detail
  } else if (Array.isArray(parsed.detail)) {
    body.detail = parsed.detail.flatMap((entry) => toIssue(entry) ?? [])
  }
  if (typeof parsed.error_type === 'string') body.error_type = parsed.error_type
  if (typeof parsed.type === 'string') body.type = parsed.type
  return body
}

/**
 * Builds the readable detail of an error response.
 *
 * @param body - The parsed error body, if any.
 * @param raw - The raw response text.
 * @returns A one-line description.
 */
function describeError(body: FalErrorBody | undefined, raw: string): string {
  if (typeof body?.detail === 'string' && body.detail) return body.detail
  if (Array.isArray(body?.detail) && body.detail.length > 0) {
    return body.detail
      .map((issue) => `${issue.loc?.join('.') || 'input'}: ${issue.msg ?? issue.type ?? 'invalid'}`)
      .join('; ')
  }
  const text = raw.trim()
  if (!text) return 'no response body'
  return text.length > RAW_DETAIL_LIMIT ? `${text.slice(0, RAW_DETAIL_LIMIT)}…` : text
}

/**
 * Builds the error for a non-2xx fal response.
 *
 * @param response - The response.
 * @param text - Its body text.
 * @param requestId - The queue request id, if assigned.
 * @returns The typed error.
 */
function httpError(response: Response, text: string, requestId?: string): FalImageError {
  const body = toErrorBody(parseJson(text))
  const firstIssue = Array.isArray(body?.detail) ? body.detail[0] : undefined
  const code =
    body?.error_type ??
    body?.type ??
    nonEmpty(response.headers.get('x-fal-error-type') ?? undefined) ??
    firstIssue?.type
  return new FalImageError(
    `fal API error ${response.status}${code ? ` (${code})` : ''}: ${describeError(body, text)}`,
    { status: response.status, code, body, requestId },
  )
}

/**
 * Builds the error for a call that ran out of its time budget.
 *
 * @param transport - The transport settings.
 * @param call - The call that timed out.
 * @param cause - The underlying abort error, if any.
 * @returns The typed error.
 */
function timeoutError(transport: FalTransport, call: FalCall, cause?: unknown): FalImageError {
  return new FalImageError(
    `fal request to ${call.model} did not finish within ${transport.timeoutMs} ms.`,
    { status: 0, code: 'timeout', requestId: call.requestId, cause },
  )
}

/**
 * Whether a thrown fetch error is an abort caused by the time budget.
 *
 * @param error - The thrown value.
 * @returns `true` for a `TimeoutError` / `AbortError`.
 */
function isAbort(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false
  return error.name === 'TimeoutError' || error.name === 'AbortError'
}

/**
 * Whether a response status is worth retrying. A 429 means fal rejected the
 * request without running it; other failures are retried only for idempotent
 * GETs, because a sync run or queue submit may already have run.
 *
 * @param status - The HTTP status.
 * @param idempotent - Whether the request is a GET.
 * @returns `true` when a retry is safe and may help.
 */
function isRetryable(status: number, idempotent: boolean): boolean {
  return status === 429 || (idempotent && status >= 500)
}

/**
 * The wait before retry number `attempt + 1`: `Retry-After` seconds when fal
 * sent them, otherwise exponential backoff from one second, capped.
 *
 * @param retryAfter - The `Retry-After` header value, if any.
 * @param attempt - The zero-based attempt that just failed.
 * @returns The delay in milliseconds.
 */
function retryDelay(retryAfter: string | null, attempt: number): number {
  const seconds = retryAfter === null ? Number.NaN : Number(retryAfter.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, RETRY_DELAY_CAP_MS)
  return Math.min(1000 * 2 ** attempt, RETRY_DELAY_CAP_MS)
}

/**
 * Waits.
 *
 * @param ms - Milliseconds to wait (negative waits are zero).
 * @returns A promise that resolves after the delay.
 */
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

/**
 * The request headers. `Authorization: Key …` is fal's scheme (not `Bearer`).
 *
 * @param apiKey - The fal key.
 * @param json - Whether a JSON body is sent.
 * @returns The headers.
 */
function headersFor(apiKey: string, json: boolean): Record<string, string> {
  return {
    Authorization: `Key ${apiKey}`,
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
  }
}

/**
 * Sends one request, retrying where {@link isRetryable} allows, and parses
 * the JSON object answer. Redirects are refused so the key is never replayed
 * to another host.
 *
 * @param transport - The transport settings.
 * @param call - The request.
 * @returns The parsed JSON object.
 * @throws {FalImageError} On a timeout, network failure, non-2xx status, or a
 *   2xx answer that is not a JSON object.
 */
async function send(transport: FalTransport, call: FalCall): Promise<Record<string, unknown>> {
  const idempotent = call.method === 'GET'
  for (let attempt = 0; ; attempt++) {
    const remaining = call.deadline - Date.now()
    if (remaining <= 0) throw timeoutError(transport, call)

    let response: Response
    try {
      response = await fetch(call.url, {
        method: call.method,
        redirect: 'error',
        headers: headersFor(transport.apiKey, call.body !== undefined),
        ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
        signal: AbortSignal.timeout(remaining),
      })
    } catch (error) {
      if (isAbort(error)) throw timeoutError(transport, call, error)
      const delay = retryDelay(null, attempt)
      if (idempotent && attempt < transport.maxRetries && delay < call.deadline - Date.now()) {
        await sleep(delay)
        continue
      }
      const reason = error instanceof Error ? error.message : String(error)
      throw new FalImageError(`fal request to ${call.model} failed: ${reason}`, {
        status: 0,
        code: 'network_error',
        requestId: call.requestId,
        cause: error,
      })
    }

    if (isRetryable(response.status, idempotent) && attempt < transport.maxRetries) {
      const delay = retryDelay(response.headers.get('retry-after'), attempt)
      if (delay < call.deadline - Date.now()) {
        // Drain the discarded answer so its connection is released.
        await response.text().catch((_error: unknown) => '')
        await sleep(delay)
        continue
      }
    }

    // Best-effort body read: a connection reset while the body streams must
    // not replace the typed error with a raw `TypeError: terminated` — the
    // status is what callers key on; an unreadable body only loses detail.
    const text = await response.text().catch((_error: unknown) => '')
    if (!response.ok) throw httpError(response, text, call.requestId)
    const parsed = parseJson(text)
    if (!isRecord(parsed)) {
      // A 2xx with a non-JSON body (a proxy interstitial, an empty answer)
      // must still surface as the typed error; 502 = "the answer is unusable".
      throw new FalImageError(
        `fal API error (502): the HTTP ${response.status} answer from ${call.model} was not a JSON object.`,
        { status: 502, code: 'invalid_response', requestId: call.requestId },
      )
    }
    return parsed
  }
}

/**
 * Returns a queue URL fal sent back, but only when it points under the
 * configured queue base URL — the key is never sent to another origin.
 *
 * @param candidate - The URL from fal's answer.
 * @param queueBaseUrl - The configured queue base URL.
 * @returns The URL, or `undefined` to fall back to a constructed one.
 */
function trustedQueueUrl(candidate: unknown, queueBaseUrl: string): string | undefined {
  if (typeof candidate !== 'string' || !URL.canParse(candidate)) return undefined
  const url = new URL(candidate)
  const base = new URL(queueBaseUrl)
  const basePath = base.pathname.replace(/\/+$/, '')
  return url.origin === base.origin && url.pathname.startsWith(`${basePath}/`)
    ? url.toString()
    : undefined
}

/**
 * Asks fal to cancel a queued request. Best-effort: fal removes a request
 * that is still `IN_QUEUE` (200) and signals one in progress (202).
 *
 * @param transport - The transport settings.
 * @param cancelUrl - The request's cancel URL.
 * @param requestId - The request id, for the log line.
 * @returns `true` when fal accepted the cancellation.
 */
async function cancelQueued(
  transport: FalTransport,
  cancelUrl: string,
  requestId: string,
): Promise<boolean> {
  try {
    const response = await fetch(cancelUrl, {
      method: 'PUT',
      redirect: 'error',
      headers: headersFor(transport.apiKey, false),
      signal: AbortSignal.timeout(CANCEL_TIMEOUT_MS),
    })
    await response.text().catch((_error: unknown) => '')
    return response.status === 200 || response.status === 202
  } catch (error) {
    // Best-effort: the caller is already failing with the timeout; record why
    // the cancel did not land, since the request may still run and be billed.
    logger.warn('fal: could not cancel a timed-out queue request', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/**
 * Runs an endpoint through fal's queue: submit, poll status until
 * `COMPLETED`, then fetch the result (which carries the error when the
 * request failed). On timeout the request is cancelled, best-effort.
 *
 * @param transport - The transport settings.
 * @param model - A validated endpoint id.
 * @param input - The model input.
 * @param deadline - Absolute deadline for the whole call.
 * @returns The model output.
 */
async function runQueued(
  transport: FalTransport,
  model: string,
  input: Record<string, unknown>,
  deadline: number,
): Promise<Record<string, unknown>> {
  const handle = await send(transport, {
    method: 'POST',
    url: `${transport.queueBaseUrl}/${model}`,
    body: input,
    deadline,
    model,
  })
  const requestId =
    typeof handle.request_id === 'string' && handle.request_id ? handle.request_id : undefined
  if (!requestId) {
    throw new FalImageError(
      `fal API error (502): the queue submit for ${model} returned no request_id.`,
      { status: 502, code: 'invalid_response' },
    )
  }
  const root = `${transport.queueBaseUrl}/${appIdOf(model)}/requests/${encodeURIComponent(requestId)}`
  const statusUrl = trustedQueueUrl(handle.status_url, transport.queueBaseUrl) ?? `${root}/status`
  const responseUrl = trustedQueueUrl(handle.response_url, transport.queueBaseUrl) ?? root
  const cancelUrl = trustedQueueUrl(handle.cancel_url, transport.queueBaseUrl) ?? `${root}/cancel`

  try {
    let state = handle
    while (state.status !== 'COMPLETED') {
      await sleep(Math.min(transport.pollIntervalMs, deadline - Date.now()))
      state = await send(transport, { method: 'GET', url: statusUrl, deadline, model, requestId })
    }
    const output = await send(transport, {
      method: 'GET',
      url: responseUrl,
      deadline,
      model,
      requestId,
    })
    if (typeof state.error === 'string' && state.error) {
      // fal reports a failed request on the result fetch; this covers a status
      // that says failed while the result endpoint still answered 2xx.
      throw new FalImageError(`fal request ${requestId} to ${model} failed: ${state.error}`, {
        status: 502,
        code: typeof state.error_type === 'string' ? state.error_type : 'request_failed',
        requestId,
      })
    }
    return output
  } catch (error) {
    if (error instanceof FalImageError && error.code === 'timeout') {
      const cancelled = await cancelQueued(transport, cancelUrl, requestId)
      throw new FalImageError(
        `fal request ${requestId} to ${model} did not finish within ${transport.timeoutMs} ms; ` +
          (cancelled
            ? 'cancellation was requested.'
            : 'it could not be cancelled and may still run (and be billed).'),
        { status: 0, code: 'timeout', requestId, cause: error },
      )
    }
    throw error
  }
}

/**
 * Runs a fal endpoint with the given input, synchronously or through the
 * queue per the configured mode, and returns the raw model output.
 *
 * @param model - The fal endpoint id, e.g. `fal-ai/flux/schnell`.
 * @param input - The model input (JSON-serializable).
 * @param config - Provider configuration; env vars fill unset fields.
 * @returns The model's output object.
 * @throws {TypeError} When the endpoint id or a URL setting is malformed.
 * @throws {Error} The tagged `config.notConfigured` error when `FAL_KEY` is unset.
 * @throws {FalImageError} When fal fails, is unreachable, or times out.
 */
export async function runFal(
  model: string,
  input: Record<string, unknown>,
  config: FalImageGenerationConfig,
): Promise<Record<string, unknown>> {
  const endpoint = assertModelId(model)
  const transport = resolveTransport(config)
  const deadline = Date.now() + transport.timeoutMs
  if (transport.mode === 'queue') return runQueued(transport, endpoint, input, deadline)
  return send(transport, {
    method: 'POST',
    url: `${transport.baseUrl}/${endpoint}`,
    body: input,
    deadline,
    model: endpoint,
  })
}
