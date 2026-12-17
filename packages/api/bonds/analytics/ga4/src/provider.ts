/**
 * The Google Analytics 4 analytics provider: `track` / `identify` / `page` /
 * `group` calls are queued per GA4 client and sent as Measurement Protocol
 * requests of at most 25 events each.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import type { AnalyticsEvent, AnalyticsPageView, AnalyticsUserProps } from '@molecule/api-analytics'
import { getLogger } from '@molecule/api-bond'

import {
  GA4_MAX_USER_PROPERTIES,
  normalizeGa4EventName,
  normalizeGa4Params,
  normalizeGa4UserProperties,
  toGa4ClientId,
} from './normalize.js'
import {
  GA4_MAX_BODY_BYTES,
  GA4_MAX_EVENTS_PER_REQUEST,
  Ga4ValidationError,
  getClient,
  resolveGa4Connection,
} from './transport.js'
import type {
  Ga4AnalyticsOptions,
  Ga4AnalyticsProvider,
  Ga4AnalyticsStats,
  Ga4CollectRequest,
  Ga4Event,
  Ga4UserProperties,
} from './types.js'

/** Each kind of warning is reported at most once per this many milliseconds. */
const WARN_INTERVAL_MS = 60_000

/** Everything queued for one GA4 client (and the user signed in on it). */
interface Batch {
  clientId: string
  userId: string | undefined
  userProperties: Ga4UserProperties
  /** `identify()` calls merged into `userProperties`. */
  identifies: number
  events: Ga4Event[]
}

/** One request ready to send, with the number of provider calls it carries. */
interface Outgoing {
  request: Ga4CollectRequest
  calls: number
}

/** What one provider call adds to the queue. */
interface Entry {
  event?: Ga4Event
  userProperties?: Ga4UserProperties
}

/**
 * An id as trimmed text; empty when missing.
 * @param value - The id as the caller passed it.
 * @returns The trimmed id, or `''`.
 */
const idText = (value: string | null | undefined): string =>
  value === undefined || value === null ? '' : String(value).trim()

/**
 * Puts a call's own fields ahead of its free-form properties: they win on a
 * name clash, and they keep their place when GA4's 25-parameter cap cuts the rest.
 * @param own - Fields the call sets itself (unset ones are left out).
 * @param rest - The caller's properties.
 * @returns One object, own fields first.
 */
const ownFirst = (
  own: Record<string, unknown>,
  rest: Record<string, unknown> | undefined,
): Record<string, unknown> => {
  const set = Object.fromEntries(
    Object.entries(own).filter(([, value]) => value !== undefined && value !== ''),
  )
  return { ...set, ...rest, ...set }
}

/**
 * Bytes a value takes in a JSON body.
 * @param value - The value.
 * @returns Its serialized size in bytes.
 */
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value))

/**
 * A numeric option, or its default when unset or not a finite number — so
 * `Number(process.env.UNSET)` (`NaN`) can never stall or unbound the queue.
 * @param value - The option as passed.
 * @param fallback - The default.
 * @param min - The smallest value allowed.
 * @returns A finite number no smaller than `min`.
 */
const numberOption = (value: number | undefined, fallback: number, min: number): number =>
  Math.max(min, value !== undefined && Number.isFinite(value) ? value : fallback)

/**
 * Creates a Google Analytics 4 analytics provider.
 *
 * Calls are queued and never wait on the network: a queued event is sent
 * after `flushIntervalMs`, at once when 25 events are waiting for one client,
 * or on `flush()` / `shutdown()`. A pending event keeps the process alive
 * until it is sent, so a script that ends normally loses nothing; call
 * `shutdown()` before `process.exit()` or a serverless freeze.
 *
 * @param options - Connection, validation and queue settings; unset connection fields fall back to the `GA4_*` env vars on every request.
 * @returns The provider. Every call rejects with the tagged config-missing error while `GA4_MEASUREMENT_ID` or `GA4_API_SECRET` is unset.
 */
export function createProvider(options: Ga4AnalyticsOptions = {}): Ga4AnalyticsProvider {
  const flushIntervalMs = numberOption(options.flushIntervalMs, 2_000, 50)
  const maxQueueEvents = numberOption(options.maxQueueEvents, 10_000, 1)
  const concurrency = Math.floor(numberOption(options.concurrency, 5, 1))
  const warnSink =
    options.warn ??
    ((message: string, detail?: Record<string, unknown>) => getLogger().warn(message, detail ?? {}))
  const client = getClient()

  const counters = { queued: 0, sent: 0, failed: 0, dropped: 0 }
  /** Queued work, one batch per GA4 client + user, in arrival order. */
  const queue = new Map<string, Batch>()
  let pending = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  /** The flush in flight (or the last one): flushes run one after another. */
  let tail: Promise<unknown> = Promise.resolve()
  const lastWarnAt = new Map<string, number>()

  const warn = (kind: string, message: string, detail?: Record<string, unknown>): void => {
    const at = Date.now()
    const last = lastWarnAt.get(kind)
    if (last !== undefined && at - last < WARN_INTERVAL_MS) return
    lastWarnAt.set(kind, at)
    try {
      warnSink(`Google Analytics 4: ${message}`, detail)
    } catch (_error) {
      // A throwing warn sink must not break the caller that tracked the event.
    }
  }

  if (options.validate) {
    warn(
      'validate',
      'validation mode is on: requests go to the validation server and nothing is recorded',
    )
  }

  /** Split one batch into requests of at most 25 events and under the body limit. */
  const toRequests = (batch: Batch): Outgoing[] => {
    const head: Ga4CollectRequest = {
      client_id: batch.clientId,
      ...(batch.userId ? { user_id: batch.userId } : {}),
    }
    // The transport adds `validation_behavior` in validation mode; count it so a
    // full request never trips its body-size check.
    const validationField: Partial<Ga4CollectRequest> = options.validate
      ? { validation_behavior: 'ENFORCE_RECOMMENDATIONS' }
      : {}
    const emptyBytes = jsonBytes({ ...head, ...validationField, events: [] })
    const outgoing: Outgoing[] = []
    // User properties ride on the batch's first request; GA4 keeps them for the user.
    let envelope: Ga4CollectRequest =
      batch.identifies > 0 ? { ...head, user_properties: batch.userProperties } : head
    let calls = batch.identifies
    let events: Ga4Event[] = []
    let bytes = jsonBytes({ ...envelope, ...validationField, events: [] })
    const close = (): void => {
      if (calls === 0) return
      outgoing.push({ request: events.length > 0 ? { ...envelope, events } : envelope, calls })
      envelope = head
      calls = 0
      events = []
      bytes = emptyBytes
    }
    for (const event of batch.events) {
      const eventBytes = jsonBytes(event) + 1
      if (emptyBytes + eventBytes >= GA4_MAX_BODY_BYTES) {
        counters.dropped++
        warn('oversized', `dropped an event larger than ${GA4_MAX_BODY_BYTES} bytes`, {
          event: event.name,
        })
        continue
      }
      if (events.length >= GA4_MAX_EVENTS_PER_REQUEST || bytes + eventBytes >= GA4_MAX_BODY_BYTES) {
        close()
      }
      events.push(event)
      calls++
      bytes += eventBytes
    }
    close()
    return outgoing
  }

  const deliver = async (request: Ga4CollectRequest): Promise<void> => {
    if (!options.validate) {
      await client.send(request, options)
      return
    }
    const messages = await client.validate(request, options)
    if (messages.length > 0) throw new Ga4ValidationError(messages)
  }

  /**
   * Send everything queued. Never rejects: resolves with the first error (or
   * `undefined`), after every request has had its one attempt. A failed
   * request is not retried — Google asks for that on a non-2xx, and resending
   * after a timeout could record the same events twice.
   */
  const drain = async (): Promise<unknown> => {
    let firstError: unknown
    try {
      if (timer) clearTimeout(timer)
      timer = null
      const outgoing = [...queue.values()].flatMap(toRequests)
      queue.clear()
      pending = 0
      for (let start = 0; start < outgoing.length; start += concurrency) {
        const group = outgoing.slice(start, start + concurrency)
        const results = await Promise.allSettled(group.map(({ request }) => deliver(request)))
        results.forEach((result, index) => {
          const { calls } = group[index]
          if (result.status === 'fulfilled') {
            counters.sent += calls
            return
          }
          const error: unknown = result.reason
          counters.failed += calls
          firstError ??= error
          const name = error instanceof Error ? error.name : 'Error'
          warn(`failed-${name}`, 'a request failed; its events were not recorded', {
            calls,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      }
    } catch (error) {
      firstError ??= error
    }
    return firstError
  }

  const drainQueued = (): Promise<unknown> => {
    tail = tail.then(drain)
    return tail
  }

  const enqueue = (identity: { userId?: string; anonymousId?: string }, entry: Entry): void => {
    // Checked on every call (never cached): a missing secret fails here, at
    // the call site, instead of at some later background flush.
    const { measurementId } = resolveGa4Connection(options)
    if (!measurementId.startsWith('G-')) {
      warn(
        'measurement-id',
        'GA4_MEASUREMENT_ID does not start with "G-". Google accepts any ID with a 204 and discards the events; use the web stream\'s Measurement ID, not its Stream ID or a UA- property ID',
      )
    }
    if (pending >= maxQueueEvents) {
      counters.dropped++
      warn('queue-full', `queue full (${maxQueueEvents} calls); dropping new calls`)
      return
    }
    const userId = idText(identity.userId) || undefined
    const clientId = toGa4ClientId(
      idText(identity.anonymousId) || userId || idText(options.defaultClientId) || 'anonymous',
    )
    const key = `${clientId}\n${userId ?? ''}`
    let batch = queue.get(key)
    if (!batch) {
      batch = { clientId, userId, userProperties: {}, identifies: 0, events: [] }
      queue.set(key, batch)
    }
    if (entry.event) batch.events.push(entry.event)
    if (entry.userProperties) {
      batch.identifies++
      batch.userProperties = Object.fromEntries(
        Object.entries({ ...batch.userProperties, ...entry.userProperties }).slice(
          0,
          GA4_MAX_USER_PROPERTIES,
        ),
      )
    }
    pending++
    counters.queued++
    if (batch.events.length >= GA4_MAX_EVENTS_PER_REQUEST) {
      void drainQueued()
      return
    }
    // Not unref'd on purpose: a pending event keeps the process alive until it is sent.
    timer ??= setTimeout(() => {
      timer = null
      void drainQueued()
    }, flushIntervalMs)
  }

  const toEvent = (
    name: string,
    properties: Record<string, unknown> | undefined,
    at?: Date,
  ): Ga4Event => {
    const params = normalizeGa4Params(properties, {
      eventName: name,
      maxValueLength: options.maxParamValueLength,
    })
    const ms = at instanceof Date && !Number.isNaN(at.getTime()) ? at.getTime() : Date.now()
    return {
      name,
      ...(Object.keys(params).length > 0 ? { params } : {}),
      // Stamped when tracked, so time spent in the queue does not shift the event.
      timestamp_micros: ms * 1000,
    }
  }

  return {
    async identify(user: AnalyticsUserProps): Promise<void> {
      // `email` and `name` are never sent: Google's terms forbid personal data in Analytics.
      const userProperties = normalizeGa4UserProperties(user.traits)
      if (Object.keys(userProperties).length === 0) {
        // Nothing GA4 can store, but an unconfigured bond still says so.
        resolveGa4Connection(options)
        return
      }
      enqueue({ userId: user.userId }, { userProperties })
    },
    async track(event: AnalyticsEvent): Promise<void> {
      enqueue(event, {
        event: toEvent(normalizeGa4EventName(event.name), event.properties, event.timestamp),
      })
    },
    async page(pageView: AnalyticsPageView): Promise<void> {
      const own = {
        page_location: pageView.url,
        page_path: pageView.path,
        page_title: pageView.name,
        page_referrer: pageView.referrer,
        page_category: pageView.category,
      }
      enqueue(pageView, { event: toEvent('page_view', ownFirst(own, pageView.properties)) })
    },
    async group(groupId: string, traits?: Record<string, unknown>): Promise<void> {
      enqueue({}, { event: toEvent('join_group', ownFirst({ group_id: groupId }, traits)) })
    },
    reset: () => Promise.resolve(),
    async flush(): Promise<void> {
      const error = await drainQueued()
      if (error !== undefined) throw error
    },
    async shutdown(): Promise<void> {
      await drainQueued()
    },
    stats(): Ga4AnalyticsStats {
      return { ...counters, pending }
    },
  }
}

let defaultProvider: Ga4AnalyticsProvider | null = null
const getDefault = (): Ga4AnalyticsProvider => (defaultProvider ??= createProvider())

/**
 * The default provider, configured from `GA4_MEASUREMENT_ID` /
 * `GA4_API_SECRET` / `GA4_BASE_URL`. Created on first use, and the
 * environment is read again on every call, so env loaded after import still
 * applies. Every call rejects with the tagged config-missing error while a
 * required secret is unset.
 */
export const provider: Ga4AnalyticsProvider = {
  identify: (user) => getDefault().identify(user),
  track: (event) => getDefault().track(event),
  page: (pageView) => getDefault().page(pageView),
  group: (groupId, traits) => getDefault().group(groupId, traits),
  reset: () => getDefault().reset(),
  flush: () => getDefault().flush(),
  shutdown: () => getDefault().shutdown(),
  stats: () => getDefault().stats(),
}
