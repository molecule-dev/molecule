/**
 * The batching queue: one bounded in-memory queue per Amplitude endpoint
 * (Identify, HTTP V2 events, Group Identify), drained in batches on a timer,
 * when a batch fills, on `flush()` and on `shutdown()`.
 *
 * @module
 */

import {
  AmplitudeApiError,
  identifyGroups,
  identifyUsers,
  resolveAmplitudeConfig,
  safeStringify,
  uploadEvents,
} from './transport.js'
import type {
  AmplitudeErrorBody,
  AmplitudeEvent,
  AmplitudeGroupIdentification,
  AmplitudeIdentification,
  AmplitudeOperation,
  AmplitudeQueue,
  AmplitudeQueueOptions,
  AmplitudeShutdownOptions,
  AmplitudeStats,
  AmplitudeUploadOptions,
} from './types.js'

const WARN_INTERVAL_MS = 60_000

/** Longest timer Node accepts; a longer `setTimeout` fires at once. */
const MAX_TIMER_MS = 2_147_483_647

/** Bytes kept free in every request body for the API key, the wrapper and request options. */
const ENVELOPE_BYTES = 1_024

/** Amplitude's cap on events per HTTP V2 request. */
const MAX_BATCH_EVENTS = 2_000

/** The longest exponential backoff between two attempts. */
const MAX_BACKOFF_MS = 60_000

/**
 * A numeric option, or its default when unset or not a finite number (a
 * `NaN` batch size would otherwise stall the drain loop).
 * @param value - The option value.
 * @param fallback - The default.
 * @returns A finite number.
 */
const setting = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback

/** One queued item: its JSON-safe copy and the bytes it adds to a request body. */
interface QueuedItem<T> {
  payload: T
  size: number
}

/** What a batch came to: answered (sent or refused), or Amplitude could not be reached. */
type Outcome = 'done' | 'unreachable'

/** `flush` retries and stops at an unreachable batch; `final` (shutdown) tries each batch once. */
type DrainMode = 'flush' | 'final'

/** The part of a lane the queue drives without knowing its item type. */
interface LaneControl {
  /** Send this lane's items in batches. */
  drain(mode: DrainMode): Promise<Outcome>
  /** Forget every waiting item. Returns how many there were. */
  clear(): number
}

/** A lane: its control plus the typed enqueue. */
interface Lane<T> {
  control: LaneControl
  enqueue(item: T): void
}

/** The items each endpoint carries, for warnings. */
const NOUNS: Readonly<Record<AmplitudeOperation, string>> = {
  upload: 'event(s)',
  identify: 'identification(s)',
  groupidentify: 'group identification(s)',
}

/**
 * Indexes of the events a 400 upload response rejected: invalid or missing
 * fields, ids shorter than the minimum length, and silenced devices.
 *
 * @param body - The parsed error body.
 * @param size - Events in the batch; indexes outside it are ignored.
 * @returns The rejected indexes.
 */
export function rejectedEventIndexes(
  body: AmplitudeErrorBody | undefined,
  size: number,
): Set<number> {
  const rejected = new Set<number>()
  if (!body) return rejected
  const lists = [
    ...Object.values(body.events_with_invalid_fields ?? {}),
    ...Object.values(body.events_with_missing_fields ?? {}),
    ...Object.values(body.events_with_invalid_id_lengths ?? {}),
    body.silenced_events ?? [],
  ]
  for (const list of lists) {
    for (const index of list) if (index >= 0 && index < size) rejected.add(index)
  }
  return rejected
}

/**
 * What a refused batch's warning says: status, Amplitude's error text, the
 * fields it named and, for too-short ids, the option that fixes it.
 *
 * @param error - The refusal.
 * @returns The warning detail.
 */
const refusalDetail = (error: AmplitudeApiError): Record<string, unknown> => {
  const body = error.body
  const fields = [
    ...new Set([
      ...Object.keys(body?.events_with_invalid_fields ?? {}),
      ...Object.keys(body?.events_with_missing_fields ?? {}),
      ...Object.keys(body?.events_with_invalid_id_lengths ?? {}),
      ...(body?.missing_field ? [body.missing_field] : []),
    ]),
  ]
  const tooShort = Object.keys(body?.events_with_invalid_id_lengths ?? {})
  return {
    status: error.status,
    ...(error.code ? { error: error.code } : {}),
    ...(fields.length > 0 ? { fields } : {}),
    ...(tooShort.length > 0
      ? {
          hint: `${tooShort.join('/')} shorter than Amplitude's minimum id length (5 by default): pass minIdLength to createProvider()`,
        }
      : {}),
  }
}

/**
 * A thrown value's message.
 * @param error - The thrown value.
 * @returns Its message or string form.
 */
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Wait `ms`, or less if `stop` aborts first (shutdown's deadline).
 *
 * @param ms - How long to wait.
 * @param stop - Ends the wait early when aborted.
 * @returns Resolves when the wait is over.
 */
const sleep = (ms: number, stop: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (stop.aborted) return resolve()
    const done = (): void => {
      clearTimeout(t)
      stop.removeEventListener('abort', done)
      resolve()
    }
    const t = setTimeout(done, ms)
    stop.addEventListener('abort', done, { once: true })
  })

/**
 * Creates the batching queue behind the Amplitude provider. Enqueueing never
 * throws and never waits on the network; the API key is read when a batch is
 * sent, so a key removed after queueing drops that batch with a warning.
 *
 * @param options - Batch, queue, retry and request settings.
 * @returns The queue.
 */
export function createAmplitudeQueue(options: AmplitudeQueueOptions = {}): AmplitudeQueue {
  const flushIntervalMs = Math.min(
    MAX_TIMER_MS,
    Math.max(50, setting(options.flushIntervalMs, 10_000)),
  )
  const maxBatchEvents = Math.max(
    1,
    Math.min(MAX_BATCH_EVENTS, Math.floor(setting(options.maxBatchEvents, 200))),
  )
  const maxBatchBytes = Math.max(4_096, setting(options.maxBatchBytes, 1_000_000))
  /** Room for items in one request body, after the envelope. */
  const batchBodyBytes = maxBatchBytes - ENVELOPE_BYTES
  const maxQueueEvents = Math.max(1, setting(options.maxQueueEvents, 10_000))
  // Never below one full batch, so any item that fits a request also fits the queue.
  const maxQueueBytes = Math.max(maxBatchBytes, setting(options.maxQueueBytes, 32_000_000))
  const maxRetries = Math.max(0, Math.floor(setting(options.maxRetries, 4)))
  const retryBaseMs = Math.min(MAX_BACKOFF_MS, Math.max(1, setting(options.retryBaseMs, 500)))
  const warnSink =
    options.warn ??
    ((message: string, detail?: Record<string, unknown>) => console.warn(message, detail ?? ''))
  const requestOptions: AmplitudeUploadOptions = {
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    timeoutMs: options.timeoutMs,
    fetch: options.fetch,
    minIdLength: options.minIdLength,
  }

  const counters = { queued: 0, sent: 0, dropped: 0 }
  /** Items waiting across all lanes. */
  let totalItems = 0
  /** Bytes waiting across all lanes. */
  let totalBytes = 0
  /** Items in the batches requests are carrying right now. */
  let inFlight = 0
  let timer: ReturnType<typeof setInterval> | null = null
  let flushing: Promise<void> | null = null
  /** One follow-up pass shared by every `flush()` called while a pass runs. */
  let followUp: Promise<void> | null = null
  let closed = false
  /**
   * Aborted when shutdown's budget runs out: every request in flight, every
   * retry wait and every drain loop (including one already running when
   * `shutdown()` was called) stops at that moment.
   */
  const stopper = new AbortController()
  const lastWarnAt = new Map<string, number>()

  const warn = (kind: string, message: string, detail?: Record<string, unknown>): void => {
    const at = Date.now()
    const last = lastWarnAt.get(kind)
    if (last !== undefined && at - last < WARN_INTERVAL_MS) return
    lastWarnAt.set(kind, at)
    try {
      warnSink(`Amplitude: ${message}`, detail)
    } catch (_error) {
      // A throwing warn sink must not break the caller that queued the item.
    }
  }

  /**
   * Builds one endpoint's lane.
   *
   * @param operation - The endpoint.
   * @param send - Sends one batch; rejects with an `AmplitudeApiError` or a network error.
   * @returns The lane.
   */
  function createLane<T>(
    operation: AmplitudeOperation,
    send: (payloads: T[], signal: AbortSignal) => Promise<unknown>,
  ): Lane<T> {
    const items: Array<QueuedItem<T>> = []
    const noun = NOUNS[operation]
    // HTTP V2 carries a JSON array (one comma per item); Identify carries the
    // array form-encoded (the comma becomes `%2C`).
    const measure = (json: string): number =>
      operation === 'upload'
        ? Buffer.byteLength(json) + 1
        : new URLSearchParams({ i: json }).toString().length + 1

    /** Take the next batch off the front, within the item and byte caps. */
    const take = (): Array<QueuedItem<T>> => {
      const batch: Array<QueuedItem<T>> = []
      let bytes = 0
      while (items.length > 0 && batch.length < maxBatchEvents) {
        const next = items[0]
        if (batch.length > 0 && bytes + next.size > batchBodyBytes) break
        items.shift()
        totalItems--
        totalBytes -= next.size
        batch.push(next)
        bytes += next.size
      }
      return batch
    }

    /**
     * Send one batch, retrying network errors, 429 and 5xx. A 413 splits the
     * batch in half; a 400 upload that names its bad events drops those and
     * sends the rest again; any other 4xx drops the batch. Every item ends up
     * counted as sent or dropped.
     */
    const sendBatch = async (batch: Array<QueuedItem<T>>, retries: number): Promise<Outcome> => {
      for (let attempt = 0; attempt <= retries && !stopper.signal.aborted; attempt++) {
        let waitMs: number | null = null
        try {
          resolveAmplitudeConfig(requestOptions)
        } catch (error) {
          counters.dropped += batch.length
          warn('config', `dropped ${batch.length} ${noun}: ${messageOf(error)}`)
          return 'done'
        }
        try {
          await send(
            batch.map((item) => item.payload),
            stopper.signal,
          )
          counters.sent += batch.length
          return 'done'
        } catch (error) {
          if (stopper.signal.aborted) break
          if (error instanceof AmplitudeApiError) {
            if (error.status === 413 && batch.length > 1) {
              const half = Math.ceil(batch.length / 2)
              const first = await sendBatch(batch.slice(0, half), retries)
              if (first === 'unreachable') {
                counters.dropped += batch.length - half
                return 'unreachable'
              }
              return sendBatch(batch.slice(half), retries)
            }
            if (error.status === 400 && operation === 'upload' && !error.body?.missing_field) {
              const rejected = rejectedEventIndexes(error.body, batch.length)
              if (rejected.size > 0 && rejected.size < batch.length) {
                counters.dropped += rejected.size
                warn(
                  'upload-rejected-events',
                  `Amplitude rejected ${rejected.size} of ${batch.length} events; sending the rest again`,
                  refusalDetail(error),
                )
                return sendBatch(
                  batch.filter((_item, index) => !rejected.has(index)),
                  retries,
                )
              }
            }
            if (error.status !== 429 && error.status < 500) {
              counters.dropped += batch.length
              warn(
                `${operation}-http-${error.status}`,
                `Amplitude refused ${batch.length} ${noun} (${error.status})`,
                refusalDetail(error),
              )
              return 'done'
            }
            waitMs = error.retryAfterMs === null ? null : Math.max(retryBaseMs, error.retryAfterMs)
          } else if (attempt === retries) {
            warn('network', `could not reach Amplitude: ${messageOf(error)}`)
          }
        }
        if (attempt < retries) {
          await sleep(
            waitMs ?? Math.min(MAX_BACKOFF_MS, retryBaseMs * 2 ** attempt),
            stopper.signal,
          )
        }
      }
      counters.dropped += batch.length
      // Stopped by shutdown's deadline: shutdown reports the loss in its own warning.
      if (retries > 0 && !stopper.signal.aborted) {
        warn('retries', `dropped ${batch.length} ${noun} after ${retries} retries`)
      }
      return 'unreachable'
    }

    const control: LaneControl = {
      async drain(mode: DrainMode): Promise<Outcome> {
        while (items.length > 0 && !stopper.signal.aborted) {
          const batch = take()
          inFlight += batch.length
          let outcome: Outcome
          try {
            outcome = await sendBatch(batch, mode === 'flush' ? maxRetries : 0)
          } finally {
            inFlight -= batch.length
          }
          // Out of retries means Amplitude is unreachable right now: stop and
          // let the next tick try again rather than burning through the queue.
          if (outcome === 'unreachable' && mode === 'flush') return 'unreachable'
        }
        return 'done'
      },
      clear(): number {
        const left = items.length
        for (const item of items) totalBytes -= item.size
        totalItems -= left
        items.length = 0
        return left
      },
    }

    return {
      control,
      enqueue(item: T): void {
        if (closed) {
          // After shutdown nothing drains the queue: count the item as dropped.
          counters.dropped++
          warn('closed', `${noun} arrived after shutdown(); dropped`)
          return
        }
        try {
          if (totalItems >= maxQueueEvents) {
            counters.dropped++
            warn('queue-full', `queue full (${maxQueueEvents} items); dropping new items`)
            return
          }
          const json = safeStringify(item)
          if (json === null) {
            counters.dropped++
            warn('unserializable', `dropped ${noun} that could not be serialized`)
            return
          }
          const size = measure(json)
          if (size > batchBodyBytes) {
            counters.dropped++
            warn('oversized', `dropped ${noun} larger than ${batchBodyBytes} bytes`)
            return
          }
          // Full by bytes: drop the NEW item, like the item cap, so the queue
          // stays contiguous from where sending stopped.
          if (totalBytes + size > maxQueueBytes) {
            counters.dropped++
            warn('queue-full-bytes', `queue full (${maxQueueBytes} bytes); dropping new items`)
            return
          }
          // A JSON copy: later changes to the caller's objects do not reach the queue.
          items.push({ payload: JSON.parse(json) as T, size })
          totalItems++
          totalBytes += size
          counters.queued++
          ensureTimer()
          if (items.length >= maxBatchEvents) void flush()
        } catch (error) {
          counters.dropped++
          warn('enqueue', `could not queue ${noun}: ${messageOf(error)}`)
        }
      },
    }
  }

  // Identify first: Amplitude applies user properties to events ingested after them.
  const identifyLane = createLane<AmplitudeIdentification>('identify', (payloads, signal) =>
    identifyUsers(payloads, { ...requestOptions, signal }),
  )
  const eventLane = createLane<AmplitudeEvent>('upload', (payloads, signal) =>
    uploadEvents(payloads, { ...requestOptions, signal }),
  )
  const groupLane = createLane<AmplitudeGroupIdentification>('groupidentify', (payloads, signal) =>
    identifyGroups(payloads, { ...requestOptions, signal }),
  )
  const lanes: LaneControl[] = [identifyLane.control, eventLane.control, groupLane.control]

  const drainAll = async (): Promise<void> => {
    for (const lane of lanes) {
      if ((await lane.drain('flush')) === 'unreachable') return
    }
  }

  /**
   * Send everything queued now. Never rejects.
   * @returns Resolves when the queue is drained or Amplitude stopped answering.
   */
  function flush(): Promise<void> {
    // After shutdown() its own final drain owns the queue.
    if (closed) return flushing ?? Promise.resolve()
    if (flushing) {
      // A pass is already running and may have passed a lane this caller just
      // filled: run one more pass after it, shared by every caller meanwhile.
      followUp ??= flushing.then(() => {
        followUp = null
        return flush()
      })
      return followUp
    }
    const pass = drainAll()
      .catch((error: unknown) => {
        warn('flush', `flush failed: ${messageOf(error)}`)
      })
      .finally(() => {
        flushing = null
      })
    flushing = pass
    return pass
  }

  /** Starts the flush timer on the first queued item (never after shutdown). */
  function ensureTimer(): void {
    if (timer || closed) return
    timer = setInterval(() => {
      void flush()
    }, flushIntervalMs)
    // An idle schedule must not keep the process alive.
    timer.unref?.()
  }

  return {
    enqueueEvent: (event) => eventLane.enqueue(event),
    enqueueIdentification: (identification) => identifyLane.enqueue(identification),
    enqueueGroupIdentification: (identification) => groupLane.enqueue(identification),
    flush,
    async shutdown({ deadlineMs = 5_000 }: AmplitudeShutdownOptions = {}): Promise<void> {
      closed = true
      if (timer) clearInterval(timer)
      timer = null
      // One budget for the whole drain, so a host's kill timeout is never
      // reached mid-drain. At the deadline the stopper aborts everything still
      // running — the requests shutdown sends AND a flush already in flight —
      // so no work outlives the promise this returns.
      // Infinity waits as long as a timer can; NaN falls back to the default.
      const budgetMs = Number.isNaN(deadlineMs)
        ? 5_000
        : Math.min(MAX_TIMER_MS, Math.max(0, deadlineMs))
      const pending = totalItems + inFlight
      const sentBefore = counters.sent
      let timedOut = false
      const stop = (): void => {
        timedOut = true
        stopper.abort()
      }
      const deadline = setTimeout(stop, budgetMs)
      if (budgetMs === 0) stop()
      try {
        if (flushing) await flushing
        // No retries here: each remaining batch gets one attempt.
        for (const lane of lanes) await lane.drain('final')
      } finally {
        clearTimeout(deadline)
        // Nothing may run after shutdown resolves.
        stopper.abort()
      }
      let left = 0
      for (const lane of lanes) left += lane.clear()
      counters.dropped += left
      const lost = Math.max(0, pending - (counters.sent - sentBefore))
      if (lost > 0) {
        warn(
          'shutdown-lost',
          timedOut
            ? `shutdown: budget of ${deadlineMs} ms exhausted; ${lost} of ${pending} pending item(s) could not be sent`
            : `shutdown: ${lost} of ${pending} pending item(s) could not be sent`,
          { lost, pending, deadlineMs },
        )
      }
    },
    stats(): AmplitudeStats {
      return { ...counters, pending: totalItems }
    },
  }
}
