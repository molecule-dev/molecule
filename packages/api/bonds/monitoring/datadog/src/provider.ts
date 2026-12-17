/**
 * Datadog monitoring provider.
 *
 * Stores registered checks in memory and runs them in parallel with a
 * per-check timeout, exactly like the default provider. Each `runAll()` also
 * buffers status and latency gauges (and, on a status change, an event) that
 * are sent to Datadog in the background.
 *
 * @module
 */

// Side-effect import: registers this bond's secret definitions so the
// runtime registry is populated even when provider.js is imported directly
// (not through the package barrel).
import './secrets.js'

import { getLogger } from '@molecule/api-bond'
import { t } from '@molecule/api-i18n'
import type {
  CheckEntry,
  CheckResult,
  CheckStatus,
  HealthCheck,
  SystemHealth,
} from '@molecule/api-monitoring'

import { DatadogApiError, submitEvent, submitSeries } from './transport.js'
import type {
  DatadogEvent,
  DatadogEventAlertType,
  DatadogMetricSeries,
  DatadogMonitoringOptions,
  DatadogMonitoringProvider,
  DatadogSubmitResult,
} from './types.js'

/**
 * The gauge value sent for each status, worst highest. Matches Datadog's
 * service check convention (0 OK, 1 WARNING, 2 CRITICAL), so a monitor on
 * `max:molecule.health.check.status{*} >= 2` alerts on any check that is down.
 */
export const DATADOG_STATUS_VALUES: Readonly<Record<CheckStatus, number>> = {
  operational: 0,
  degraded: 1,
  down: 2,
}

/** Default metric name prefix. */
export const DATADOG_DEFAULT_METRIC_PREFIX = 'molecule.health'

/** The longest delay `setTimeout` honors; larger values fire at once. */
const MAX_TIMER_MS = 2_147_483_647

/** Datadog drops points older than one hour; keep a margin for clock skew. */
const MAX_POINT_AGE_SECONDS = 55 * 60

/** Datadog refuses events dated more than 18 hours ago; keep a margin. */
const MAX_EVENT_AGE_SECONDS = 17 * 60 * 60

/** Datadog's limits on event fields and tags, in characters. */
const EVENT_TITLE_MAX = 100
const EVENT_TEXT_MAX = 4000
const AGGREGATION_KEY_MAX = 100
const TAG_MAX = 200

/** Metric prefix rule: starts with a letter; letters, digits and `_` in dot-separated parts. */
const METRIC_PREFIX_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*$/

/**
 * Computes the aggregate worst status from an array of individual statuses.
 * @param statuses - Array of individual check statuses to aggregate.
 * @returns The worst status across all entries.
 */
const worstStatus = (statuses: CheckStatus[]): CheckStatus => {
  if (statuses.length === 0) return 'operational'
  return statuses.reduce((worst, s) =>
    DATADOG_STATUS_VALUES[s] > DATADOG_STATUS_VALUES[worst] ? s : worst,
  )
}

/**
 * Wraps a check's Promise with a per-check timeout.
 *
 * The timer is cleared as soon as the race settles — a lingering timer would
 * keep the process event loop alive for up to `ms` after every `runAll()`.
 *
 * @param promise - The check promise to wrap.
 * @param ms - Timeout duration in milliseconds.
 * @returns A Promise that resolves to a 'down' result if the timeout fires first.
 */
const withTimeout = (promise: Promise<CheckResult>, ms: number): Promise<CheckResult> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<CheckResult>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          status: 'down',
          message: t(
            'monitoring.check.timedOut',
            { timeoutMs: ms },
            {
              defaultValue: 'Check timed out after {{timeoutMs}}ms.',
            },
          ),
        }),
      ms,
    )
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Checks a numeric option: a whole number from 1 to `max`, or the fallback
 * when the option is left out.
 * @param name - The option name, for the error message.
 * @param value - The value passed.
 * @param fallback - The default.
 * @param max - The largest allowed value.
 * @returns The value to use.
 * @throws {RangeError} When the value is not a whole number from 1 to `max`.
 */
const positiveInteger = (
  name: string,
  value: number | undefined,
  fallback: number,
  max: number,
): number => {
  if (value === undefined) return fallback
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new RangeError(
      `createProvider(): ${name} must be a whole number from 1 to ${max} (got ${String(value)}). Leave it out to use the default ${fallback}.`,
    )
  }
  return value
}

/**
 * Cuts a string to at most `max` characters (code points), marking a cut with `…`.
 * @param text - The text.
 * @param max - The largest allowed length.
 * @returns The text, shortened when needed.
 */
const truncate = (text: string, max: number): string => {
  const chars = Array.from(text)
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`
}

/**
 * Reads an optional tag value: the option when given, else the trimmed
 * environment variable, read at call time.
 * @param option - The value from the options.
 * @param envKey - The environment variable to fall back to.
 * @returns The value, or `undefined` when neither is set.
 */
const tagValue = (option: string | undefined, envKey: string): string | undefined => {
  const value = (option ?? process.env[envKey])?.trim()
  return value || undefined
}

/**
 * Describes a thrown value for a log line.
 * @param error - The thrown value.
 * @returns Its message, or its string form.
 */
const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Whether a failed send may succeed later, so its data should stay buffered:
 * anything except a non-retryable Datadog answer (a bad key, a malformed or
 * oversized payload). A network error, a timeout, a missing `DD_API_KEY` or
 * a bad `DD_SITE` can all be fixed without losing the data.
 * @param error - The thrown value.
 * @returns `true` when the data should be kept for the next flush.
 */
const shouldRetain = (error: unknown): boolean =>
  !(error instanceof DatadogApiError) || error.retryable

/**
 * Creates a Datadog monitoring provider.
 *
 * Checks run in process exactly as in the default provider. Each `runAll()`
 * buffers `<prefix>.status` (overall), `<prefix>.check.status` and
 * `<prefix>.check.latency` gauges, tagged `env`, `service`, `version`,
 * `check_name` and `check_category`, plus one event per status change. The
 * buffer is flushed in the background every `flushIntervalMs`, as soon as
 * `maxBatchSize` series wait, on `flush()`, and on `shutdown()`.
 *
 * @param options - Configuration options.
 * @returns A MonitoringProvider with `flush()` and `shutdown()`.
 * @throws {RangeError} When a numeric option is not a whole number in range,
 *   or `maxBufferSize` is smaller than `maxBatchSize`.
 * @throws {TypeError} When `metricPrefix` or a tag is malformed.
 */
export const createProvider = (options?: DatadogMonitoringOptions): DatadogMonitoringProvider => {
  const checkTimeoutMs = positiveInteger(
    'checkTimeoutMs',
    options?.checkTimeoutMs,
    10_000,
    MAX_TIMER_MS,
  )
  const flushIntervalMs = positiveInteger(
    'flushIntervalMs',
    options?.flushIntervalMs,
    10_000,
    MAX_TIMER_MS,
  )
  const requestTimeoutMs = positiveInteger(
    'requestTimeoutMs',
    options?.requestTimeoutMs,
    10_000,
    MAX_TIMER_MS,
  )
  const maxBatchSize = positiveInteger(
    'maxBatchSize',
    options?.maxBatchSize,
    200,
    Number.MAX_SAFE_INTEGER,
  )
  const maxBufferSize = positiveInteger(
    'maxBufferSize',
    options?.maxBufferSize,
    2000,
    Number.MAX_SAFE_INTEGER,
  )
  if (maxBufferSize < maxBatchSize) {
    // A buffer smaller than one batch never fills a batch, so the immediate
    // flush never fires and data is dropped between timer flushes.
    throw new RangeError(
      `createProvider(): maxBufferSize (${maxBufferSize}) must be at least maxBatchSize (${maxBatchSize}). Raise maxBufferSize or lower maxBatchSize.`,
    )
  }

  const metricPrefix = options?.metricPrefix ?? DATADOG_DEFAULT_METRIC_PREFIX
  if (!METRIC_PREFIX_PATTERN.test(metricPrefix) || metricPrefix.length > 150) {
    throw new TypeError(
      `createProvider(): metricPrefix must start with a letter, contain only letters, digits, "_" and single dots, and be at most 150 characters (got ${JSON.stringify(metricPrefix.slice(0, 160))}).`,
    )
  }

  const extraTags = (options?.tags ?? []).map((tag) => tag.trim())
  for (const tag of extraTags) {
    if (!tag || tag.length > TAG_MAX) {
      throw new TypeError(
        `createProvider(): every entry of tags must be a non-empty "key:value" string of at most ${TAG_MAX} characters (got ${JSON.stringify(tag.slice(0, 40))}).`,
      )
    }
  }

  const sendEvents = options?.events ?? true
  const checks = new Map<string, HealthCheck>()
  const logger = getLogger()
  let latest: SystemHealth | null = null

  let seriesBuffer: DatadogMetricSeries[] = []
  let eventBuffer: DatadogEvent[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let flushChain: Promise<void> = Promise.resolve()
  let stopped = false
  let shutdownPromise: Promise<void> | undefined
  // Export problems log at warn once, then at debug until a flush succeeds —
  // a Datadog outage must not write the same warn line every interval.
  let exportHealthy = true
  let lastPartialError: string | undefined

  /**
   * Logs an export problem: at warn on the first one since the last
   * successful flush, at debug after that.
   * @param message - The problem.
   */
  const reportExportProblem = (message: string): void => {
    if (exportHealthy) {
      exportHealthy = false
      logger.warn(message)
    } else {
      logger.debug(message)
    }
  }

  /**
   * Keeps the buffers within `maxBufferSize`, dropping the oldest entries.
   */
  const trimBuffers = (): void => {
    const extraSeries = seriesBuffer.length - maxBufferSize
    if (extraSeries > 0) {
      seriesBuffer.splice(0, extraSeries)
      reportExportProblem(
        `Datadog export buffer full: dropped the ${extraSeries} oldest metric series (maxBufferSize ${maxBufferSize}).`,
      )
    }
    const extraEvents = eventBuffer.length - maxBufferSize
    if (extraEvents > 0) {
      eventBuffer.splice(0, extraEvents)
      reportExportProblem(
        `Datadog export buffer full: dropped the ${extraEvents} oldest events (maxBufferSize ${maxBufferSize}).`,
      )
    }
  }

  /**
   * Drops points and events Datadog would refuse for their age (after a long
   * outage), so one stale batch cannot block the fresh data behind it.
   */
  const dropStale = (): void => {
    const nowSeconds = Math.floor(Date.now() / 1000)
    const pointCutoff = nowSeconds - MAX_POINT_AGE_SECONDS
    const eventCutoff = nowSeconds - MAX_EVENT_AGE_SECONDS
    const freshSeries = seriesBuffer.filter((series) =>
      series.points.every((point) => point.timestamp >= pointCutoff),
    )
    const freshEvents = eventBuffer.filter((event) => event.date_happened >= eventCutoff)
    const dropped =
      seriesBuffer.length - freshSeries.length + (eventBuffer.length - freshEvents.length)
    if (dropped > 0) {
      logger.debug(`Datadog export: dropped ${dropped} buffered items too old for Datadog.`)
    }
    seriesBuffer = freshSeries
    eventBuffer = freshEvents
  }

  /**
   * Starts the background flush timer unless one is pending. The timer is
   * unref'd so it never keeps a finished process alive — call `shutdown()`
   * to send the last buffered data.
   */
  const scheduleFlush = (): void => {
    if (timer !== undefined || stopped) return
    timer = setTimeout(() => {
      timer = undefined
      void backgroundFlush()
    }, flushIntervalMs)
    timer.unref()
  }

  /**
   * Sends the whole buffer: series in batches of `maxBatchSize`, then events
   * one by one. A failed send puts retryable data back at the front of its
   * buffer and rethrows.
   */
  const flushNow = async (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    dropStale()
    if (seriesBuffer.length === 0 && eventBuffer.length === 0) return

    try {
      while (seriesBuffer.length > 0) {
        const batch = seriesBuffer.splice(0, maxBatchSize)
        let result: DatadogSubmitResult
        try {
          result = await submitSeries(batch, { timeoutMs: requestTimeoutMs })
        } catch (error) {
          if (shouldRetain(error)) {
            seriesBuffer = [...batch, ...seriesBuffer]
            trimBuffers()
          }
          throw error
        }
        if (result.errors.length > 0) {
          const message = `Datadog accepted the metric series but refused some of them: ${result.errors.join('; ')}`
          if (message !== lastPartialError) {
            lastPartialError = message
            logger.warn(message)
          } else {
            logger.debug(message)
          }
        }
      }

      while (eventBuffer.length > 0) {
        const event = eventBuffer.shift()
        if (event === undefined) break
        try {
          await submitEvent(event, { timeoutMs: requestTimeoutMs })
        } catch (error) {
          if (shouldRetain(error)) {
            eventBuffer = [event, ...eventBuffer]
            trimBuffers()
          }
          throw error
        }
      }

      if (!exportHealthy) {
        exportHealthy = true
        logger.info('Datadog export recovered: buffered telemetry was sent.')
      }
    } finally {
      if (seriesBuffer.length > 0 || eventBuffer.length > 0) scheduleFlush()
    }
  }

  /**
   * Runs `flushNow()` after any flush already in progress, so two flushes
   * never send the same data and `await flush()` covers everything buffered
   * before the call.
   * @returns Resolves once this flush finished.
   */
  const flush = (): Promise<void> => {
    const run = flushChain.then(flushNow)
    flushChain = run.catch((_error) => {
      // Intentional noop — the caller of THIS flush receives the rejection;
      // the chain only orders flushes and must keep running after a failure.
    })
    return run
  }

  /**
   * A flush started by the timer or a full batch: failures are logged, never thrown.
   * @returns Resolves once the flush finished or failed.
   */
  const backgroundFlush = (): Promise<void> =>
    flush().catch((error) => {
      reportExportProblem(`Datadog export failed: ${describeError(error)}`)
    })

  /**
   * Builds the tags sent with every metric and event, reading `DD_ENV`,
   * `DD_SERVICE` and `DD_VERSION` at call time.
   * @returns The base tags.
   */
  const baseTags = (): string[] => {
    const tags: string[] = []
    const env = tagValue(options?.env, 'DD_ENV')
    const service = tagValue(options?.service, 'DD_SERVICE')
    const version = tagValue(options?.version, 'DD_VERSION')
    if (env) tags.push(`env:${env}`)
    if (service) tags.push(`service:${service}`)
    if (version) tags.push(`version:${version}`)
    return [...tags, ...extraTags]
  }

  /**
   * Builds the event for a check whose status changed, or `null` when the
   * change is not worth an event (a first run that is operational).
   * @param entry - The check result.
   * @param previousStatus - The status from the previous run, if any.
   * @param tags - The tags for this check.
   * @param timestamp - POSIX seconds.
   * @returns The event, or `null`.
   */
  const transitionEvent = (
    entry: CheckEntry,
    previousStatus: CheckStatus | undefined,
    tags: string[],
    timestamp: number,
  ): DatadogEvent | null => {
    let alertType: DatadogEventAlertType
    let title: string
    if (entry.status === 'down') {
      alertType = 'error'
      title = `Health check '${entry.name}' is down`
    } else if (entry.status === 'degraded') {
      alertType = 'warning'
      title = `Health check '${entry.name}' is degraded`
    } else if (previousStatus !== undefined) {
      alertType = 'success'
      title = `Health check '${entry.name}' recovered`
    } else {
      return null
    }
    const lines = [
      entry.message ?? 'no details',
      `Category: ${entry.category}`,
      ...(previousStatus !== undefined ? [`Previous status: ${previousStatus}`] : []),
      ...(entry.latencyMs !== undefined ? [`Latency: ${entry.latencyMs} ms`] : []),
    ]
    return {
      title: truncate(title, EVENT_TITLE_MAX),
      text: truncate(lines.join('\n'), EVENT_TEXT_MAX),
      alert_type: alertType,
      date_happened: timestamp,
      tags,
      aggregation_key: truncate(`${metricPrefix}.check:${entry.name}`, AGGREGATION_KEY_MAX),
      priority: 'normal',
    }
  }

  /**
   * Buffers one run's series and events and starts a flush when due.
   * @param results - The check results.
   * @param overall - The overall status.
   * @param previousChecks - The previous run's results, if any.
   */
  const record = (
    results: CheckEntry[],
    overall: CheckStatus,
    previousChecks: Record<string, CheckEntry> | undefined,
  ): void => {
    if (stopped) return
    const timestamp = Math.floor(Date.now() / 1000)
    const tags = baseTags()
    const bufferedBefore = seriesBuffer.length

    seriesBuffer.push({
      metric: `${metricPrefix}.status`,
      type: 3,
      points: [{ timestamp, value: DATADOG_STATUS_VALUES[overall] }],
      tags,
    })

    for (const entry of results) {
      const checkTags = [
        ...tags,
        truncate(`check_name:${entry.name}`, TAG_MAX),
        truncate(`check_category:${entry.category}`, TAG_MAX),
      ]
      seriesBuffer.push({
        metric: `${metricPrefix}.check.status`,
        type: 3,
        points: [{ timestamp, value: DATADOG_STATUS_VALUES[entry.status] }],
        tags: checkTags,
      })
      if (entry.latencyMs !== undefined) {
        seriesBuffer.push({
          metric: `${metricPrefix}.check.latency`,
          type: 3,
          points: [{ timestamp, value: entry.latencyMs }],
          tags: checkTags,
          unit: 'millisecond',
        })
      }

      const previousStatus = previousChecks?.[entry.name]?.status
      if (sendEvents && previousStatus !== entry.status) {
        const event = transitionEvent(entry, previousStatus, checkTags, timestamp)
        if (event) eventBuffer.push(event)
      }
    }

    trimBuffers()
    // Flush at once only when THIS run filled a batch. During an outage the
    // retained data keeps the buffer full, and retrying on every runAll()
    // (a /health endpoint polled every few seconds) would hammer Datadog;
    // the timer retries once per flushIntervalMs instead.
    if (bufferedBefore < maxBatchSize && seriesBuffer.length >= maxBatchSize) {
      void backgroundFlush()
    } else {
      scheduleFlush()
    }
  }

  return {
    register(check: HealthCheck): void {
      checks.set(check.name, check)
    },

    deregister(name: string): boolean {
      return checks.delete(name)
    },

    async runAll(): Promise<SystemHealth> {
      const entries = Array.from(checks.values())
      const now = new Date().toISOString()

      const results = await Promise.all(
        entries.map(async (check): Promise<CheckEntry> => {
          const checkedAt = new Date().toISOString()
          // Time every check at the provider level so a custom check that
          // does not self-report latency still gets a latency gauge.
          const started = Date.now()
          let result: CheckResult
          try {
            result = await withTimeout(check.check(), checkTimeoutMs)
          } catch (error) {
            // A throwing check is THAT check's failure, not the snapshot's:
            // report it as 'down' with the thrown message instead of
            // rejecting runAll().
            result = {
              status: 'down',
              message: describeError(error),
            }
          }
          return {
            name: check.name,
            category: check.category,
            checkedAt,
            ...result,
            latencyMs: result.latencyMs ?? Date.now() - started,
          }
        }),
      )

      const checksMap: Record<string, CheckEntry> = {}
      for (const entry of results) {
        checksMap[entry.name] = entry
      }

      // Compare against the PREVIOUS snapshot so only a status TRANSITION
      // logs at warn (and posts a Datadog event); a steady-state repeat of
      // an already-reported down/degraded check logs at debug.
      const previousChecks = latest?.checks
      for (const entry of results) {
        const previousStatus = previousChecks?.[entry.name]?.status
        const transitioned = previousStatus !== entry.status

        if (entry.status === 'down' || entry.status === 'degraded') {
          const detail = `Health check '${entry.name}' is ${entry.status}: ${entry.message ?? 'no details'}`
          if (transitioned) {
            logger.warn(detail)
          } else {
            logger.debug(detail)
          }
        } else if (transitioned && previousStatus !== undefined) {
          logger.info(
            `Health check '${entry.name}' recovered (was ${previousStatus}, now operational)`,
          )
        }
      }

      const overall = worstStatus(results.map((r) => r.status))

      latest = {
        status: overall,
        checks: checksMap,
        timestamp: now,
      }

      record(results, overall, previousChecks)

      logger.debug(`Health checks completed: ${overall} (${results.length} checks)`)

      return latest
    },

    getLatest(): SystemHealth | null {
      return latest
    },

    getRegisteredChecks(): string[] {
      return Array.from(checks.keys())
    },

    flush,

    shutdown(): Promise<void> {
      if (!shutdownPromise) {
        stopped = true
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        shutdownPromise = flush().catch((error) => {
          logger.warn(`Datadog final flush on shutdown failed: ${describeError(error)}`)
        })
      }
      return shutdownPromise
    },
  }
}

/** Default provider instance (lazy-initialised singleton). */
let _provider: DatadogMonitoringProvider | null = null

/**
 * The provider implementation, created with default options on first use.
 * Pass it to `setProvider()` from `@molecule/api-monitoring`.
 */
export const provider: DatadogMonitoringProvider = new Proxy({} as DatadogMonitoringProvider, {
  get(_, prop, receiver) {
    if (!_provider) _provider = createProvider()
    return Reflect.get(_provider, prop, receiver)
  },
  // set trap: methods run with `this` bound to the proxy — without it, instance-state writes land on the dummy target and are lost (see api-push-notifications-web-push)
  set(_, prop, value) {
    if (!_provider) _provider = createProvider()
    return Reflect.set(_provider, prop, value)
  },
})
