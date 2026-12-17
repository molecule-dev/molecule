/**
 * Trigger.dev HTTP client — thin `fetch` wrappers around the v3 management
 * REST API: trigger a task, batch-trigger tasks, retrieve a run, cancel a run.
 *
 * @module
 */

import { randomUUID } from 'node:crypto'

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  requireTriggerSecretKey,
  resolveTriggerApiUrl,
  TRIGGER_DEV_MAX_ATTEMPTS,
  TRIGGER_DEV_MAX_RUN_TAGS,
  TRIGGER_DEV_MAX_TAG_LENGTH,
  TRIGGER_DEV_REQUEST_TIMEOUT_MS,
} from './config.js'
import type {
  TriggerDevBatchResult,
  TriggerDevCancelResult,
  TriggerDevErrorBody,
  TriggerDevOperation,
  TriggerDevRun,
  TriggerDevRunError,
  TriggerDevRunStatus,
  TriggerDevTaskRequest,
  TriggerDevTriggeredRun,
  TriggerDevTriggerOptions,
  TriggerDevTriggerTasksResult,
} from './types.js'

/** The `bond` name reported with `trackBondFailure`. */
const BOND = 'workflow-trigger-dev'

/** First retry delay; doubled for each further attempt unless `Retry-After` says otherwise. */
const RETRY_BASE_DELAY_MS = 1_000

/** The longest a single retry waits, whatever `Retry-After` asks for. */
const RETRY_MAX_DELAY_MS = 10_000

/** What each operation is for, named in the config-missing error. */
const CAPABILITY: Record<TriggerDevOperation, string> = {
  triggerTask: 'Trigger.dev task triggering',
  batchTriggerTasks: 'Trigger.dev task triggering',
  getRun: 'Trigger.dev run lookup',
  cancelRun: 'Trigger.dev run cancellation',
}

/** Every run status this bond knows. */
const RUN_STATUSES: readonly TriggerDevRunStatus[] = [
  'PENDING_VERSION',
  'DELAYED',
  'QUEUED',
  'DEQUEUED',
  'EXECUTING',
  'WAITING',
  'REATTEMPTING',
  'FROZEN',
  'COMPLETED',
  'CANCELED',
  'FAILED',
  'CRASHED',
  'INTERRUPTED',
  'SYSTEM_FAILURE',
  'EXPIRED',
  'TIMED_OUT',
  'UNKNOWN',
]

/** Statuses after which a run never changes again. */
const FINISHED_RUN_STATUSES: ReadonlySet<TriggerDevRunStatus> = new Set<TriggerDevRunStatus>([
  'COMPLETED',
  'CANCELED',
  'FAILED',
  'CRASHED',
  'INTERRUPTED',
  'SYSTEM_FAILURE',
  'EXPIRED',
  'TIMED_OUT',
])

/**
 * Maps an HTTP status to the stable `code` used when Trigger.dev's body carries none.
 *
 * @param status - The HTTP status.
 * @returns A snake_case error code.
 */
const codeForStatus = (status: number): string => {
  switch (status) {
    case 400:
      return 'bad_request'
    case 401:
      return 'unauthorized'
    case 403:
      return 'forbidden'
    case 404:
      return 'not_found'
    case 408:
      return 'request_timeout'
    case 409:
      return 'conflict'
    case 413:
      return 'payload_too_large'
    case 422:
      return 'unprocessable_entity'
    case 429:
      return 'rate_limited'
    default:
      return status >= 500 ? 'server_error' : `http_${status}`
  }
}

/**
 * A response from the Trigger.dev API that this bond cannot use: a non-2xx
 * status, or a 2xx body missing what the endpoint promises (`code`
 * `'invalid_response'`, usually a `TRIGGER_API_URL` that is not a Trigger.dev
 * instance).
 *
 * `status` is the HTTP status, `code` is the body's `code` when present or a
 * stable code derived from the status (`unauthorized`, `not_found`,
 * `rate_limited`, `server_error`, …), and `body` is the parsed error body.
 * Deliberately NOT tagged with `statusCode` / `errorKey`: Trigger.dev's status
 * describes OUR request to Trigger.dev (a 401 is a bad secret key, a 404 an
 * unknown task), not the caller's request to the app, so the API middleware
 * must fall through to its generic 500 rather than echo it.
 */
export class TriggerDevApiError extends Error {
  /** HTTP status of the Trigger.dev response. */
  readonly status: number
  /** Machine-readable error code (see the class description). */
  readonly code: string
  /** The parsed error body, when the response was a JSON object. */
  readonly body: TriggerDevErrorBody | undefined

  /**
   * Builds the error from a Trigger.dev response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body has no `error`).
   * @param override - A code and message replacing the derived ones (for unusable 2xx bodies).
   */
  constructor(
    status: number,
    body: TriggerDevErrorBody | undefined,
    rawBody: string,
    override?: { code: string; message: string },
  ) {
    const code = override?.code ?? body?.code ?? codeForStatus(status)
    const detail =
      override?.message ?? body?.error ?? (rawBody.trim().slice(0, 500) || 'no response body')
    super(`Trigger.dev API error ${status} (${code}): ${detail}`)
    this.name = 'TriggerDevApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

/**
 * A request to Trigger.dev that got no HTTP response: a DNS, connection or TLS
 * failure, or no answer within {@link TRIGGER_DEV_REQUEST_TIMEOUT_MS}. Thrown
 * after the retries are used up; the original error is its `cause`.
 */
export class TriggerDevNetworkError extends Error {
  /** The operation whose request failed. */
  readonly operation: TriggerDevOperation
  /** Whether the request was aborted by the timeout. */
  readonly timedOut: boolean

  /**
   * Builds the error for one failed request.
   *
   * @param operation - The operation whose request failed.
   * @param cause - The error `fetch` threw.
   */
  constructor(operation: TriggerDevOperation, cause: unknown) {
    const timedOut = isTimeoutError(cause)
    const reason = cause instanceof Error ? cause.message : String(cause)
    super(
      timedOut
        ? `Trigger.dev ${operation} request got no response within ${TRIGGER_DEV_REQUEST_TIMEOUT_MS} ms`
        : `Trigger.dev ${operation} request failed before a response: ${reason}`,
      { cause },
    )
    this.name = 'TriggerDevNetworkError'
    this.operation = operation
    this.timedOut = timedOut
  }
}

/**
 * Whether a value is a non-null object (a JSON object on the wire).
 *
 * @param value - The value to check.
 * @returns `true` for an object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Returns a value when it is a non-empty string.
 *
 * @param value - The value to check.
 * @returns The string, or `undefined`.
 */
const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

/**
 * Returns a value when it is a finite number.
 *
 * @param value - The value to check.
 * @returns The number, or `undefined`.
 */
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/**
 * Whether an error is the abort raised by `AbortSignal.timeout()`.
 *
 * @param error - The error `fetch` threw.
 * @returns `true` for a timeout abort.
 */
function isTimeoutError(error: unknown): boolean {
  return isRecord(error) && (error.name === 'TimeoutError' || error.name === 'AbortError')
}

/**
 * Whether a string is a run status this bond knows.
 *
 * @param value - The status string.
 * @returns `true` when it is a {@link TriggerDevRunStatus}.
 */
function isKnownRunStatus(value: string): value is TriggerDevRunStatus {
  return (RUN_STATUSES as readonly string[]).includes(value)
}

/**
 * Whether a run status is final — the run will not change again.
 *
 * @param status - The run status.
 * @returns `true` for `COMPLETED`, `CANCELED`, `FAILED`, `CRASHED`,
 *   `INTERRUPTED`, `SYSTEM_FAILURE`, `EXPIRED` and `TIMED_OUT`.
 */
export function isFinishedRunStatus(status: TriggerDevRunStatus): boolean {
  return FINISHED_RUN_STATUSES.has(status)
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
 * Narrows a parsed error response to Trigger.dev's `{ error }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
function toErrorBody(parsed: unknown): TriggerDevErrorBody | undefined {
  if (!isRecord(parsed)) return undefined
  return {
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
  }
}

/**
 * Whether a failed status is worth another attempt (the official SDK retries the same set).
 *
 * @param status - The HTTP status.
 * @returns `true` for 408, 409, 429 and 5xx.
 */
const isRetryableStatus = (status: number): boolean =>
  status === 408 || status === 409 || status === 429 || status >= 500

/**
 * Computes the wait before the next attempt.
 *
 * @param attempt - The attempt that just failed (1-based).
 * @param retryAfter - The response's `Retry-After` header, if any.
 * @returns Milliseconds to wait, capped at 10 seconds.
 */
function retryDelayMs(attempt: number, retryAfter: string | null): number {
  let delay = RETRY_BASE_DELAY_MS * 2 ** (attempt - 1)
  if (retryAfter) {
    const seconds = Number(retryAfter)
    const at = Date.parse(retryAfter)
    if (Number.isFinite(seconds)) delay = seconds * 1_000
    else if (!Number.isNaN(at)) delay = at - Date.now()
  }
  return Math.min(Math.max(delay, 0), RETRY_MAX_DELAY_MS)
}

/**
 * Waits for the given time.
 *
 * @param ms - Milliseconds to wait.
 * @returns A promise resolving after the wait.
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Builds the error for a 2xx response missing what the endpoint promises, and reports it.
 *
 * @param operation - The operation that got the response.
 * @param status - The HTTP status.
 * @param text - The raw response text.
 * @param message - What was missing.
 * @returns The error to throw.
 */
function invalidResponse(
  operation: TriggerDevOperation,
  status: number,
  text: string,
  message: string,
): TriggerDevApiError {
  trackBondFailure({ bond: BOND, operation, error: { name: 'TriggerDevInvalidResponse' } })
  return new TriggerDevApiError(status, undefined, text, { code: 'invalid_response', message })
}

/** One request to the Trigger.dev API. */
interface RequestSpec {
  /** The operation, for errors and telemetry. */
  operation: TriggerDevOperation
  /** The HTTP method. */
  method: 'GET' | 'POST'
  /** The path after the API origin, e.g. `/api/v3/runs/run_123`. */
  path: string
  /** The JSON body, when the request has one. */
  body?: unknown
  /** Resolve a Trigger.dev JSON 404 (`{ error }`) to `null` instead of throwing. */
  notFoundAsNull?: boolean
}

/** A 2xx response. */
interface RequestOutcome {
  /** The HTTP status. */
  status: number
  /** The parsed JSON body (`undefined` when empty or not JSON). */
  parsed: unknown
  /** The raw response text. */
  text: string
}

/** The result of one fetch attempt: a response, or the error `fetch` threw. */
type Attempt =
  | { ok: true; status: number; success: boolean; text: string; retryAfter: string | null }
  | { ok: false; error: unknown }

/**
 * Sends one HTTP request (no retries).
 *
 * @param url - The full URL.
 * @param init - The request init.
 * @returns The response details, or the thrown error.
 */
async function attemptFetch(url: string, init: RequestInit): Promise<Attempt> {
  try {
    const response = await fetch(url, {
      ...init,
      signal: AbortSignal.timeout(TRIGGER_DEV_REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    return {
      ok: true,
      status: response.status,
      success: response.ok,
      text,
      retryAfter: response.headers.get('retry-after'),
    }
  } catch (error) {
    return { ok: false, error }
  }
}

function request(spec: RequestSpec & { notFoundAsNull: true }): Promise<RequestOutcome | null>
function request(spec: RequestSpec & { notFoundAsNull?: false }): Promise<RequestOutcome>
/**
 * Sends a request to the Trigger.dev API, retrying network failures, 408, 409,
 * 429 and 5xx (every request this bond sends is safe to repeat: triggers carry
 * an idempotency key). Reads `TRIGGER_SECRET_KEY` / `TRIGGER_API_URL` on each call.
 *
 * @param spec - The request.
 * @returns The 2xx response, or `null` for a Trigger.dev 404 when `notFoundAsNull` is set.
 * @throws {Error} `configNotConfiguredError` when `TRIGGER_SECRET_KEY` is not set.
 * @throws {TriggerDevApiError} On a non-2xx response once retries are used up.
 * @throws {TriggerDevNetworkError} When no response arrives once retries are used up.
 */
async function request(spec: RequestSpec): Promise<RequestOutcome | null> {
  const secretKey = requireTriggerSecretKey(CAPABILITY[spec.operation])
  const url = `${resolveTriggerApiUrl()}${spec.path}`
  const headers: Record<string, string> = {
    Authorization: `Bearer ${secretKey}`,
    Accept: 'application/json',
  }
  if (spec.body !== undefined) headers['Content-Type'] = 'application/json'
  const init: RequestInit = {
    method: spec.method,
    redirect: 'error',
    headers,
    body: spec.body === undefined ? undefined : JSON.stringify(spec.body),
  }

  for (let attempt = 1; ; attempt += 1) {
    const result = await attemptFetch(url, init)
    const lastAttempt = attempt >= TRIGGER_DEV_MAX_ATTEMPTS

    if (!result.ok) {
      if (!lastAttempt) {
        await sleep(retryDelayMs(attempt, null))
        continue
      }
      const failure = new TriggerDevNetworkError(spec.operation, result.error)
      trackBondFailure({
        bond: BOND,
        operation: spec.operation,
        error: { name: failure.timedOut ? 'TriggerDevTimeout' : 'TriggerDevNetworkError' },
      })
      throw failure
    }

    const parsed = parseJson(result.text)
    if (result.success) return { status: result.status, parsed, text: result.text }

    const errorBody = toErrorBody(parsed)
    // Only Trigger.dev's own JSON 404 means "no such run": an HTML or empty
    // 404 is a wrong TRIGGER_API_URL and must not read as a missing run.
    if (spec.notFoundAsNull && result.status === 404 && errorBody?.error !== undefined) return null

    if (!lastAttempt && isRetryableStatus(result.status)) {
      await sleep(retryDelayMs(attempt, result.retryAfter))
      continue
    }
    trackBondFailure({
      bond: BOND,
      operation: spec.operation,
      error: { name: `TriggerDevHttp${result.status}` },
    })
    throw new TriggerDevApiError(result.status, errorBody, result.text)
  }
}

/**
 * Checks a task identifier.
 *
 * @param taskId - The task identifier.
 * @throws {TypeError} When it is not a non-empty string.
 */
function assertTaskId(taskId: unknown): asserts taskId is string {
  if (typeof taskId !== 'string' || taskId.trim() === '') {
    throw new TypeError(
      'A Trigger.dev task identifier must be a non-empty string — the id passed to task({ id }) in your Trigger.dev project',
    )
  }
}

/**
 * Checks a run ID.
 *
 * @param runId - The run ID.
 * @throws {TypeError} When it is not a non-empty string.
 */
function assertRunId(runId: unknown): asserts runId is string {
  if (typeof runId !== 'string' || runId.trim() === '') {
    throw new TypeError('A Trigger.dev run ID must be a non-empty string (run_…)')
  }
}

/**
 * Checks run tags against Trigger.dev's limits before anything is sent.
 *
 * @param tags - The tags.
 * @throws {TypeError} When there are more than 10 or one is empty or 128+ characters long.
 */
function assertTags(tags: readonly string[]): void {
  if (tags.length > TRIGGER_DEV_MAX_RUN_TAGS) {
    throw new TypeError(
      `A Trigger.dev run takes at most ${TRIGGER_DEV_MAX_RUN_TAGS} tags; got ${tags.length}`,
    )
  }
  for (const tag of tags) {
    if (typeof tag !== 'string' || tag.length === 0 || tag.length > TRIGGER_DEV_MAX_TAG_LENGTH) {
      throw new TypeError(
        `Each Trigger.dev run tag must be a string of 1 to ${TRIGGER_DEV_MAX_TAG_LENGTH} characters`,
      )
    }
  }
}

/**
 * Converts run options to Trigger.dev's wire shape, adding a random
 * idempotency key when none is set so a retried request never starts a
 * second run.
 *
 * @param options - The run options.
 * @returns The wire `options` object.
 */
function toWireOptions(options: TriggerDevTriggerOptions | undefined): Record<string, unknown> {
  const wire: Record<string, unknown> = {
    idempotencyKey: options?.idempotencyKey ?? randomUUID(),
  }
  if (!options) return wire
  if (options.queue !== undefined) wire.queue = { name: options.queue }
  if (options.concurrencyKey !== undefined) wire.concurrencyKey = options.concurrencyKey
  if (options.ttl !== undefined) wire.ttl = options.ttl
  if (options.delay !== undefined) {
    wire.delay = options.delay instanceof Date ? options.delay.toISOString() : options.delay
  }
  if (options.tags !== undefined) {
    assertTags(options.tags)
    wire.tags = options.tags
  }
  if (options.machine !== undefined) wire.machine = options.machine
  return wire
}

/**
 * Converts a task request to the trigger body (`payload`, `context`, `options`).
 *
 * @param taskRequest - The task request.
 * @returns The wire body.
 */
function toWireBody(taskRequest: TriggerDevTaskRequest): Record<string, unknown> {
  assertTaskId(taskRequest.taskId)
  const body: Record<string, unknown> = { options: toWireOptions(taskRequest.options) }
  if (taskRequest.payload !== undefined) body.payload = taskRequest.payload
  if (taskRequest.context !== undefined) body.context = taskRequest.context
  return body
}

/**
 * Triggers one Trigger.dev task (`POST /api/v1/tasks/{taskId}/trigger`).
 *
 * The request always carries an idempotency key — `options.idempotencyKey`
 * when set, otherwise a random one — so a retried request (network failure,
 * 408/409/429/5xx) returns the same run instead of starting a second one.
 *
 * @param taskId - The task identifier (the `id` passed to `task({ id })`).
 * @param payload - The JSON payload the task receives.
 * @param options - Run options (queue, concurrency key, idempotency key, TTL, delay, tags, machine).
 * @returns The created run's ID and task.
 * @throws {TypeError} When `taskId` is empty or the tags break Trigger.dev's limits.
 * @throws {Error} `configNotConfiguredError` when `TRIGGER_SECRET_KEY` is not set.
 * @throws {TriggerDevApiError} On a non-2xx response (404: no deployed task with that id).
 * @throws {TriggerDevNetworkError} When Trigger.dev cannot be reached.
 */
export async function triggerTask(
  taskId: string,
  payload?: unknown,
  options?: TriggerDevTriggerOptions,
): Promise<TriggerDevTriggeredRun> {
  const body = toWireBody({ taskId, payload, options })
  const outcome = await request({
    operation: 'triggerTask',
    method: 'POST',
    path: `/api/v1/tasks/${encodeURIComponent(taskId)}/trigger`,
    body,
  })
  const runId = isRecord(outcome.parsed) ? nonEmptyString(outcome.parsed.id) : undefined
  if (!runId) {
    throw invalidResponse('triggerTask', outcome.status, outcome.text, 'response has no run id')
  }
  return { runId, taskId }
}

/**
 * Triggers several tasks in one request (`POST /api/v1/tasks/batch`). Each
 * item names its own task. Trigger.dev accepts up to 1,000 items per batch
 * (500 on servers before SDK 4.3.1).
 *
 * @param requests - The tasks to trigger, at least one.
 * @returns The batch ID and one run per item, in request order.
 * @throws {TypeError} When `requests` is empty, a task id is empty, or tags break Trigger.dev's limits.
 * @throws {Error} `configNotConfiguredError` when `TRIGGER_SECRET_KEY` is not set.
 * @throws {TriggerDevApiError} On a non-2xx response.
 * @throws {TriggerDevNetworkError} When Trigger.dev cannot be reached.
 */
export async function batchTriggerTasks(
  requests: readonly TriggerDevTaskRequest[],
): Promise<TriggerDevBatchResult> {
  if (!Array.isArray(requests) || requests.length === 0) {
    throw new TypeError('batchTriggerTasks() needs at least one task request')
  }
  const items = requests.map((taskRequest) => ({
    task: taskRequest.taskId,
    ...toWireBody(taskRequest),
  }))
  const outcome = await request({
    operation: 'batchTriggerTasks',
    method: 'POST',
    path: '/api/v1/tasks/batch',
    body: { items },
  })
  const { parsed, status, text } = outcome

  // The documented body is `{ batchId, runs: string[] }`; newer servers answer
  // `{ id, runs: [{ id, taskIdentifier }] }`. Both are accepted.
  const batchId = isRecord(parsed)
    ? (nonEmptyString(parsed.batchId) ?? nonEmptyString(parsed.id))
    : undefined
  const rawRuns = isRecord(parsed) && Array.isArray(parsed.runs) ? parsed.runs : undefined
  if (!batchId || !rawRuns || rawRuns.length !== requests.length) {
    throw invalidResponse(
      'batchTriggerTasks',
      status,
      text,
      `response has no batch id or not one run per item (${requests.length} sent)`,
    )
  }

  const runs = requests.map((sent, index): TriggerDevTriggeredRun => {
    const entry: unknown = rawRuns[index]
    const runId = isRecord(entry) ? nonEmptyString(entry.id) : nonEmptyString(entry)
    if (!runId) {
      throw invalidResponse('batchTriggerTasks', status, text, `run ${index} has no run id`)
    }
    const taskId =
      (isRecord(entry) ? nonEmptyString(entry.taskIdentifier) : undefined) ?? sent.taskId
    return { runId, taskId }
  })
  return { batchId, runs }
}

/**
 * Triggers any number of tasks the cheapest way: nothing for an empty list,
 * `triggerTask()` for one request, `batchTriggerTasks()` for two or more.
 * Re-sending the same requests (with their idempotency keys) never starts
 * a task twice — this is how to retry a `TriggerDevWorkflowDispatchError`.
 *
 * @param requests - The tasks to trigger.
 * @returns The batch ID (`null` unless two or more were sent) and the runs, in request order.
 * @throws {TypeError} When a task id is empty or tags break Trigger.dev's limits.
 * @throws {Error} `configNotConfiguredError` when `TRIGGER_SECRET_KEY` is not set.
 * @throws {TriggerDevApiError} On a non-2xx response.
 * @throws {TriggerDevNetworkError} When Trigger.dev cannot be reached.
 */
export async function triggerTasks(
  requests: readonly TriggerDevTaskRequest[],
): Promise<TriggerDevTriggerTasksResult> {
  const [first, ...rest] = requests
  if (!first) return { batchId: null, runs: [] }
  if (rest.length === 0) {
    return { batchId: null, runs: [await triggerTask(first.taskId, first.payload, first.options)] }
  }
  return batchTriggerTasks(requests)
}

/**
 * Normalizes a retrieved run.
 *
 * @param outcome - The 2xx response.
 * @returns The run.
 * @throws {TriggerDevApiError} When the body is not a run.
 */
function toRun(outcome: RequestOutcome): TriggerDevRun {
  const { parsed, status, text } = outcome
  if (!isRecord(parsed)) throw invalidResponse('getRun', status, text, 'response is not a run')
  const id = nonEmptyString(parsed.id)
  const rawStatus = nonEmptyString(parsed.status)
  const taskIdentifier = nonEmptyString(parsed.taskIdentifier)
  const createdAt = nonEmptyString(parsed.createdAt)
  const updatedAt = nonEmptyString(parsed.updatedAt)
  if (!id || !rawStatus || !taskIdentifier || !createdAt || !updatedAt) {
    throw invalidResponse(
      'getRun',
      status,
      text,
      'response lacks id, status, taskIdentifier, createdAt or updatedAt',
    )
  }

  const runStatus: TriggerDevRunStatus = isKnownRunStatus(rawStatus) ? rawStatus : 'UNKNOWN'
  let error: TriggerDevRunError | undefined
  if (isRecord(parsed.error) && typeof parsed.error.message === 'string') {
    error = {
      message: parsed.error.message,
      name: nonEmptyString(parsed.error.name),
      stackTrace: nonEmptyString(parsed.error.stackTrace),
    }
  }

  return {
    id,
    status: runStatus,
    rawStatus,
    isFinished: isFinishedRunStatus(runStatus),
    taskIdentifier,
    createdAt,
    updatedAt,
    startedAt: nonEmptyString(parsed.startedAt),
    finishedAt: nonEmptyString(parsed.finishedAt),
    delayedUntil: nonEmptyString(parsed.delayedUntil),
    expiredAt: nonEmptyString(parsed.expiredAt),
    idempotencyKey: nonEmptyString(parsed.idempotencyKey),
    version:
      typeof parsed.version === 'number' ? String(parsed.version) : nonEmptyString(parsed.version),
    isTest: parsed.isTest === true,
    tags: Array.isArray(parsed.tags)
      ? parsed.tags.filter((tag): tag is string => typeof tag === 'string')
      : [],
    metadata: isRecord(parsed.metadata) ? parsed.metadata : undefined,
    payload: parsed.payload,
    payloadPresignedUrl: nonEmptyString(parsed.payloadPresignedUrl),
    output: parsed.output,
    outputPresignedUrl: nonEmptyString(parsed.outputPresignedUrl),
    error,
    attemptCount: finiteNumber(parsed.attemptCount) ?? 0,
    batchId: nonEmptyString(parsed.batchId),
    costInCents: finiteNumber(parsed.costInCents),
    durationMs: finiteNumber(parsed.durationMs),
  }
}

/**
 * Retrieves a run's status, payload, output and error (`GET /api/v3/runs/{runId}`).
 *
 * Resolves `null` when Trigger.dev answers that the run does not exist — an
 * unknown ID, or a run past your plan's retention window. A 404 that is not
 * Trigger.dev's JSON error (a wrong `TRIGGER_API_URL`) throws instead.
 *
 * @param runId - The run ID (`run_…`).
 * @returns The run, or `null` when Trigger.dev has no such run.
 * @throws {TypeError} When `runId` is empty.
 * @throws {Error} `configNotConfiguredError` when `TRIGGER_SECRET_KEY` is not set.
 * @throws {TriggerDevApiError} On any other non-2xx response.
 * @throws {TriggerDevNetworkError} When Trigger.dev cannot be reached.
 */
export async function getRun(runId: string): Promise<TriggerDevRun | null> {
  assertRunId(runId)
  const outcome = await request({
    operation: 'getRun',
    method: 'GET',
    path: `/api/v3/runs/${encodeURIComponent(runId)}`,
    notFoundAsNull: true,
  })
  return outcome ? toRun(outcome) : null
}

/**
 * Cancels an in-progress run (`POST /api/v2/runs/{runId}/cancel`). Cancelling
 * a run that already finished is accepted and has no effect, so it is safe
 * to call more than once.
 *
 * @param runId - The run ID (`run_…`).
 * @returns The ID of the run the cancel was accepted for.
 * @throws {TypeError} When `runId` is empty.
 * @throws {Error} `configNotConfiguredError` when `TRIGGER_SECRET_KEY` is not set.
 * @throws {TriggerDevApiError} On a non-2xx response (404: no such run).
 * @throws {TriggerDevNetworkError} When Trigger.dev cannot be reached.
 */
export async function cancelRun(runId: string): Promise<TriggerDevCancelResult> {
  assertRunId(runId)
  const outcome = await request({
    operation: 'cancelRun',
    method: 'POST',
    path: `/api/v2/runs/${encodeURIComponent(runId)}/cancel`,
  })
  const id = isRecord(outcome.parsed) ? nonEmptyString(outcome.parsed.id) : undefined
  return { runId: id ?? runId }
}
