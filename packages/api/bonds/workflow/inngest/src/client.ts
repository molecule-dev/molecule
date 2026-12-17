/**
 * Inngest HTTP client — thin `fetch` wrappers around the Event API
 * (`POST <event base>/e/:eventKey`) and the REST API v1 lookups
 * (`GET <api base>/v1/events/:id`, `/v1/events/:id/runs`, `/v1/runs/:id`).
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when client.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { trackBondFailure } from '@molecule/api-analytics'

import {
  envHeaders,
  INNGEST_REQUEST_TIMEOUT_MS,
  requireEventKey,
  requireSigningKeys,
  resolveApiBaseUrl,
  resolveEventBaseUrl,
} from './config.js'
import type {
  InngestErrorBody,
  InngestEvent,
  InngestEventPayload,
  InngestRun,
  InngestRunStatus,
  InngestSendResult,
} from './types.js'

export {
  INNGEST_DEFAULT_API_BASE_URL,
  INNGEST_DEFAULT_EVENT_BASE_URL,
  INNGEST_REQUEST_TIMEOUT_MS,
} from './config.js'

/** The bond id reported to `trackBondFailure`. */
const BOND = 'workflow-inngest'

/** Inngest's documented maximum event name length. */
const MAX_EVENT_NAME_LENGTH = 256

/** Inngest's documented maximum number of events in one send request. */
const MAX_EVENTS_PER_SEND = 5000

/** What the signing key authenticates in this module, named in a config-missing error. */
const REST_CAPABILITY = 'Inngest run and event lookup'

/**
 * A non-2xx (or malformed) response from an Inngest API.
 *
 * `status` is the HTTP status, `code` is a machine-readable code when the body
 * carried one, and `body` is the parsed error body. Deliberately NOT tagged
 * with `statusCode` / `errorKey`: Inngest's status describes OUR request to
 * Inngest (a 401 is a bad key, a 413 an oversized event), not the caller's
 * request to the app, so the API middleware must fall through to its generic
 * 500 rather than echo it.
 */
export class InngestApiError extends Error {
  /** HTTP status of the Inngest response. */
  readonly status: number
  /** Machine-readable error code from the body, when present. */
  readonly code: string | undefined
  /** The parsed error body, when the response was a JSON object. */
  readonly body: InngestErrorBody | undefined

  /**
   * Builds the error from an Inngest response.
   *
   * @param status - HTTP status of the response.
   * @param body - The parsed error body, if the response was a JSON object.
   * @param rawBody - The raw response text (used in the message when the body had no `error`).
   * @param detail - Overrides the message detail (for a 2xx response with an unexpected shape).
   */
  constructor(
    status: number,
    body: InngestErrorBody | undefined,
    rawBody: string,
    detail?: string,
  ) {
    const reason = detail ?? body?.error ?? (rawBody.trim().slice(0, 300) || 'no response body')
    super(`Inngest API error ${status}${body?.code ? ` (${body.code})` : ''}: ${reason}`)
    this.name = 'InngestApiError'
    this.status = status
    this.code = body?.code
    this.body = body
  }
}

/**
 * Whether a value is a non-null, non-array object (a JSON object on the wire).
 *
 * @param value - The parsed value.
 * @returns `true` for a plain object.
 */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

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
 * Narrows a parsed error response to Inngest's `{ error, status }` shape.
 *
 * @param parsed - The parsed response body.
 * @returns The error body, or `undefined` when the body was not a JSON object.
 */
const toErrorBody = (parsed: unknown): InngestErrorBody | undefined => {
  if (!isRecord(parsed)) return undefined
  return {
    error: typeof parsed.error === 'string' ? parsed.error : undefined,
    code: typeof parsed.code === 'string' ? parsed.code : undefined,
    status: typeof parsed.status === 'number' ? parsed.status : undefined,
  }
}

/**
 * Runs one vendor call, reporting a vendor HTTP error or network failure to
 * `trackBondFailure` before rethrowing it unchanged.
 *
 * @param operation - The operation name reported with the failure.
 * @param run - The request to perform.
 * @returns Whatever `run` resolves to.
 */
async function tracked<T>(operation: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    trackBondFailure({
      bond: BOND,
      operation,
      error,
      ...(error instanceof InngestApiError ? { detail: `HTTP ${error.status}` } : {}),
    })
    throw error
  }
}

/**
 * Checks one outgoing event before anything is sent.
 *
 * @param event - The event to check.
 * @param index - Its position in the batch, for the error message.
 * @throws {TypeError} When the name is empty or too long, or `data` is not an object.
 */
function assertEventPayload(event: InngestEventPayload, index: number): void {
  if (typeof event?.name !== 'string' || event.name.trim() === '') {
    throw new TypeError(`Inngest event #${index} needs a non-empty name`)
  }
  if (event.name.length > MAX_EVENT_NAME_LENGTH) {
    throw new TypeError(
      `Inngest event name '${event.name.slice(0, 40)}…' is longer than ${MAX_EVENT_NAME_LENGTH} characters`,
    )
  }
  if (!isRecord(event.data)) {
    throw new TypeError(`Inngest event '${event.name}' needs a data object`)
  }
}

/**
 * Sends one or more events to Inngest's Event API.
 *
 * Inngest starts every function triggered by each event. Re-sending an event
 * with the same `id` within 24 hours stores it again but starts no new run, so
 * retrying a failed send with the SAME payload object is safe.
 *
 * @param events - One event or a batch (at most 5,000; keep the request under your plan's event size limit).
 * @returns Inngest's internal event IDs, in send order.
 * @throws {TypeError} When the batch is empty, too large, or an event is malformed.
 * @throws {Error} A tagged config-missing error when `INNGEST_EVENT_KEY` is unset.
 * @throws {InngestApiError} When Inngest rejects the request or accepts fewer events than were sent.
 */
export async function sendInngestEvents(
  events: InngestEventPayload | InngestEventPayload[],
): Promise<InngestSendResult> {
  const batch = Array.isArray(events) ? events : [events]
  if (batch.length === 0) throw new TypeError('sendInngestEvents() needs at least one event')
  if (batch.length > MAX_EVENTS_PER_SEND) {
    throw new TypeError(
      `sendInngestEvents() takes at most ${MAX_EVENTS_PER_SEND} events per call; split the batch`,
    )
  }
  batch.forEach(assertEventPayload)

  const eventKey = requireEventKey()
  const url = `${resolveEventBaseUrl()}/e/${encodeURIComponent(eventKey)}`
  const body = JSON.stringify(batch)

  return tracked('send', async () => {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...envHeaders() },
      body,
      signal: AbortSignal.timeout(INNGEST_REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    const parsed = parseJson(text)
    const bodyStatus = isRecord(parsed) && typeof parsed.status === 'number' ? parsed.status : 0

    if (!response.ok || bodyStatus >= 400) {
      throw new InngestApiError(
        response.ok ? bodyStatus : response.status,
        toErrorBody(parsed),
        text,
      )
    }

    const ids =
      isRecord(parsed) &&
      Array.isArray(parsed.ids) &&
      parsed.ids.every((id): id is string => typeof id === 'string')
        ? parsed.ids
        : undefined
    if (!ids || ids.length !== batch.length) {
      throw new InngestApiError(
        response.status,
        toErrorBody(parsed),
        text,
        `Inngest accepted ${ids?.length ?? 0} of ${batch.length} event(s)`,
      )
    }

    return { ids, status: bodyStatus || response.status }
  })
}

/**
 * Performs one authenticated GET against the REST API. A 401 is retried once
 * with `INNGEST_SIGNING_KEY_FALLBACK` when it is set (key rotation).
 *
 * A 404 whose body is Inngest's JSON error object means "no such resource" and
 * resolves to `null`; any other 404 (an HTML page from a wrong
 * `INNGEST_API_BASE_URL`) is an error, so a misconfigured base URL can never
 * pass for "not found".
 *
 * @param path - The path under the base URL, starting with `/v1/`.
 * @param operation - The operation name reported on failure.
 * @returns The parsed JSON body, or `null` for a genuine 404.
 */
async function restGet(path: string, operation: string): Promise<unknown> {
  const keys = requireSigningKeys(REST_CAPABILITY)
  const url = `${resolveApiBaseUrl()}${path}`

  /**
   * Sends the GET with one signing key and reads the whole body.
   *
   * @param key - The signing key to authenticate with.
   * @returns The response and its body text.
   */
  const request = async (key: string): Promise<{ response: Response; text: string }> => {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json', ...envHeaders() },
      signal: AbortSignal.timeout(INNGEST_REQUEST_TIMEOUT_MS),
    })
    return { response, text: await response.text() }
  }

  return tracked(operation, async () => {
    let { response, text } = await request(keys[0])
    if (response.status === 401 && keys[1]) ({ response, text } = await request(keys[1]))

    const parsed = parseJson(text)
    if (response.status === 404 && isRecord(parsed)) return null
    if (!response.ok) throw new InngestApiError(response.status, toErrorBody(parsed), text)
    if (!isRecord(parsed)) {
      throw new InngestApiError(
        response.status,
        undefined,
        text,
        'response body is not a JSON object',
      )
    }
    return parsed
  })
}

/**
 * Builds a response-shape error and reports it to `trackBondFailure`, since a
 * 2xx body that breaks the v1 schema is a vendor failure too.
 *
 * @param operation - The operation name reported with the failure.
 * @param what - What was being read, for the message.
 * @returns The error to throw.
 */
function shapeFailure(operation: string, what: string): InngestApiError {
  const error = new InngestApiError(
    200,
    undefined,
    '',
    `unexpected ${what} shape in the REST response`,
  )
  trackBondFailure({ bond: BOND, operation, error, detail: 'unexpected response shape' })
  return error
}

/**
 * Normalizes a REST event record.
 *
 * @param raw - One element of `data` from the REST response.
 * @returns The normalized event, or `undefined` when a required field is missing.
 */
function toEvent(raw: unknown): InngestEvent | undefined {
  if (!isRecord(raw)) return undefined
  const { internal_id: internalId, name, ts, receivedAt } = raw
  if (typeof internalId !== 'string' || typeof name !== 'string') return undefined
  return {
    internalId,
    id: typeof raw.id === 'string' ? raw.id : '',
    name,
    data: isRecord(raw.data) ? raw.data : {},
    ts: typeof ts === 'number' ? ts : 0,
    receivedAt: typeof receivedAt === 'string' ? receivedAt : '',
  }
}

/** The run statuses the REST API v1 schema documents (anything else normalizes to `'Unknown'`). */
const KNOWN_RUN_STATUSES: readonly InngestRunStatus[] = [
  'Running',
  'Completed',
  'Failed',
  'Cancelled',
]

/**
 * Normalizes a REST function-run record.
 *
 * @param raw - A run object from the REST response.
 * @returns The normalized run, or `undefined` when a required field is missing.
 */
function toRun(raw: unknown): InngestRun | undefined {
  if (!isRecord(raw)) return undefined
  const { run_id: runId, function_id: functionId, status, run_started_at: startedAt } = raw
  if (typeof runId !== 'string' || typeof functionId !== 'string' || typeof status !== 'string') {
    return undefined
  }
  return {
    runId,
    functionId,
    status: KNOWN_RUN_STATUSES.find((known) => known === status) ?? 'Unknown',
    startedAt: typeof startedAt === 'string' ? startedAt : '',
    endedAt: typeof raw.ended_at === 'string' ? raw.ended_at : null,
    eventId: typeof raw.event_id === 'string' ? raw.event_id : null,
    output: raw.output,
  }
}

/**
 * Checks that an ID argument is a non-empty string.
 *
 * @param value - The ID to check.
 * @param label - Its name, for the error message.
 * @throws {TypeError} When it is empty or not a string.
 */
function assertId(value: string, label: string): void {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string`)
  }
}

/**
 * Fetches one event by Inngest's internal event ID.
 *
 * Inngest keeps events only for its plan's history retention (24 hours on
 * Free up to 90 days on Enterprise); an older event resolves to `null`.
 *
 * @param internalId - The internal event ID (an element of `InngestSendResult.ids`).
 * @returns The event, or `null` when Inngest has no such event.
 * @throws {Error} A tagged config-missing error when `INNGEST_SIGNING_KEY` is unset.
 * @throws {InngestApiError} On any other non-2xx or malformed response.
 */
export async function getInngestEvent(internalId: string): Promise<InngestEvent | null> {
  assertId(internalId, 'internalId')
  const parsed = await restGet(`/v1/events/${encodeURIComponent(internalId)}`, 'getEvent')
  if (parsed === null) return null
  const event = isRecord(parsed) ? toEvent(parsed.data) : undefined
  if (!event) throw shapeFailure('getEvent', 'event')
  return event
}

/**
 * Lists the function runs an event triggered — e.g. the side-effect functions
 * a workflow transition started — so callers can poll their status.
 *
 * @param internalId - The internal event ID (an element of `InngestDispatchResult.eventIds`).
 * @returns The runs (empty when the event triggered none or Inngest has no such event).
 * @throws {Error} A tagged config-missing error when `INNGEST_SIGNING_KEY` is unset.
 * @throws {InngestApiError} On any other non-2xx or malformed response.
 */
export async function listInngestEventRuns(internalId: string): Promise<InngestRun[]> {
  assertId(internalId, 'internalId')
  const parsed = await restGet(`/v1/events/${encodeURIComponent(internalId)}/runs`, 'listEventRuns')
  if (parsed === null) return []
  const data = isRecord(parsed) ? parsed.data : undefined
  if (!Array.isArray(data)) throw shapeFailure('listEventRuns', 'run list')
  const runs = data.map(toRun)
  if (runs.some((run) => run === undefined)) throw shapeFailure('listEventRuns', 'run')
  return runs.filter((run): run is InngestRun => run !== undefined)
}

/**
 * Fetches one function run by its run ID.
 *
 * @param runId - The run ID (`InngestRun.runId`).
 * @returns The run, or `null` when Inngest has no such run.
 * @throws {Error} A tagged config-missing error when `INNGEST_SIGNING_KEY` is unset.
 * @throws {InngestApiError} On any other non-2xx or malformed response.
 */
export async function getInngestRun(runId: string): Promise<InngestRun | null> {
  assertId(runId, 'runId')
  const parsed = await restGet(`/v1/runs/${encodeURIComponent(runId)}`, 'getRun')
  if (parsed === null) return null
  const run = isRecord(parsed) ? toRun(parsed.data) : undefined
  if (!run) throw shapeFailure('getRun', 'run')
  return run
}
