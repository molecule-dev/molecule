/**
 * OpenTelemetry monitoring provider.
 *
 * Runs health checks exactly like the default in-process provider (parallel,
 * per-check timeout, worst status wins) and records every `runAll()` as OTLP
 * telemetry: gauges for the overall and per-check status and latency, and one
 * trace with a span per check. Telemetry is buffered and exported in batches
 * in the background, so a slow or unreachable endpoint never delays or fails
 * a health check.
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

import { generateSpanId, generateTraceId, OTLP_STATUS_CODE_ERROR } from './otlp.js'
import {
  exportMetrics,
  exportTraces,
  OPENTELEMETRY_MAX_TIMER_MS,
  OpenTelemetryApiError,
  OTLP_METRICS_PATH,
  resolveExportTimeoutMs,
  resolveSignalUrl,
} from './transport.js'
import type {
  OpenTelemetryMonitoringOptions,
  OpenTelemetryMonitoringProvider,
  OtlpAttributes,
  OtlpExportResult,
  OtlpGaugeSample,
  OtlpSpanRecord,
} from './types.js'

/** The gauge that carries the overall health status of each `runAll()`. */
export const OPENTELEMETRY_HEALTH_STATUS_METRIC = 'molecule.health.status'

/** The gauge that carries each check's status, labelled with the check's name and category. */
export const OPENTELEMETRY_CHECK_STATUS_METRIC = 'molecule.health.check.status'

/** The gauge that carries each check's latency in milliseconds. */
export const OPENTELEMETRY_CHECK_LATENCY_METRIC = 'molecule.health.check.latency'

/**
 * The number each status is exported as on the status gauges — higher is
 * worse, so `> 0` alerts on anything that is not operational.
 */
export const OPENTELEMETRY_STATUS_VALUES: Readonly<Record<CheckStatus, number>> = {
  operational: 0,
  degraded: 1,
  down: 2,
}

/** The longest wait between two export attempts while the endpoint keeps failing. */
const MAX_RETRY_DELAY_MS = 60000

/** One check's result with the wall-clock times its span is drawn from. */
interface TimedEntry {
  /** The check's entry in the health snapshot. */
  entry: CheckEntry
  /** The check's latency, as reported in the entry. */
  latencyMs: number
  /** When the check started, in milliseconds since the Unix epoch. */
  startedMs: number
  /** When the check settled, in milliseconds since the Unix epoch. */
  endedMs: number
}

/**
 * Computes the aggregate worst status from an array of individual statuses.
 * @param statuses - Array of individual check statuses to aggregate.
 * @returns The worst status across all entries.
 */
const worstStatus = (statuses: CheckStatus[]): CheckStatus => {
  if (statuses.length === 0) return 'operational'
  return statuses.reduce((worst, s) =>
    OPENTELEMETRY_STATUS_VALUES[s] > OPENTELEMETRY_STATUS_VALUES[worst] ? s : worst,
  )
}

/**
 * Wraps a check's Promise with a per-check timeout.
 *
 * The timer is cleared as soon as the race settles — a lingering timer would
 * keep the process event loop alive for up to `ms` (10s by default) after
 * every `runAll()`, stalling short-lived scripts and test runners.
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

/** The numeric options `createProvider()` checks, and the range each accepts. */
interface NumericOptionRule {
  /** The smallest value accepted. */
  min: number
  /** The largest value accepted; no upper bound when left out. */
  max?: number
  /** Whether the value must be a whole number. */
  integer: boolean
}

/**
 * Reads one numeric option: its default when left out, the value itself when
 * it is in range. Anything else (`NaN` from `Number()` of an unset variable,
 * `Infinity`, a negative count) throws: a count of `NaN` would never drain
 * the buffer, and a delay past the timer limit fires after 1 ms in a loop.
 *
 * @param name - The option's name, for the error message.
 * @param value - The value passed, if any.
 * @param fallback - The default.
 * @param rule - The range the option accepts.
 * @returns The value to use.
 * @throws {RangeError} When the value is out of range.
 */
const readNumericOption = (
  name: 'checkTimeoutMs' | 'flushIntervalMs' | 'maxBatchSize' | 'maxQueueSize',
  value: number | undefined,
  fallback: number,
  rule: NumericOptionRule,
): number => {
  if (value === undefined) return fallback
  const valid =
    (rule.integer ? Number.isInteger(value) : Number.isFinite(value)) &&
    value >= rule.min &&
    (rule.max === undefined || value <= rule.max)
  if (valid) return value
  const range =
    rule.max === undefined ? `of at least ${rule.min}` : `from ${rule.min} to ${rule.max}`
  throw new RangeError(
    `createProvider(): ${name} must be ${rule.integer ? 'a whole number' : 'a number'} ${range}; ` +
      `got ${String(value)}. Leave it out for the default (${fallback}).`,
  )
}

/**
 * Describes a failed export for the log: the error's message, with the
 * underlying cause when there is one (`fetch failed` alone says nothing).
 * @param error - The thrown value.
 * @returns The description.
 */
const describeError = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  return error.cause instanceof Error ? `${error.message} (${error.cause.message})` : error.message
}

/**
 * Creates an OpenTelemetry monitoring provider. Creating it reads no
 * environment and starts no timer: the `OTEL_*` variables are read on each
 * export, and the flush timer runs only while telemetry is buffered. The
 * options themselves are checked now, so a bad value fails at startup rather
 * than on every export.
 *
 * @param options - Configuration options.
 * @returns A MonitoringProvider implementation with `flush()` and `shutdown()`.
 * @throws {RangeError} When a numeric option is out of range (see {@link OpenTelemetryMonitoringOptions}).
 * @throws {TypeError} When the `endpoint` option is not a usable OTLP/HTTP base URL.
 */
export const createProvider = (
  options: OpenTelemetryMonitoringOptions = {},
): OpenTelemetryMonitoringProvider => {
  const checkTimeoutMs = readNumericOption('checkTimeoutMs', options.checkTimeoutMs, 10000, {
    min: 1,
    max: OPENTELEMETRY_MAX_TIMER_MS,
    integer: false,
  })
  const flushIntervalMs = readNumericOption('flushIntervalMs', options.flushIntervalMs, 5000, {
    min: 0,
    max: OPENTELEMETRY_MAX_TIMER_MS,
    integer: false,
  })
  const maxBatchSize = readNumericOption('maxBatchSize', options.maxBatchSize, 512, {
    min: 1,
    integer: true,
  })
  const maxQueueSize = Math.max(
    maxBatchSize,
    readNumericOption('maxQueueSize', options.maxQueueSize, 2048, { min: 1, integer: true }),
  )
  resolveExportTimeoutMs(options)
  // Only an explicit option is checked here: the variable is read on each
  // export, since a secrets bond may set it after this provider is created.
  if (options.endpoint?.trim()) resolveSignalUrl(OTLP_METRICS_PATH, options)
  const checks = new Map<string, HealthCheck>()
  const logger = getLogger()
  const samples: OtlpGaugeSample[] = []
  const spans: OtlpSpanRecord[] = []
  /** The last partial-success note logged at warn, per signal. */
  const reportedRejections = new Map<string, string>()
  let latest: SystemHealth | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  /** The end of the flush chain; never rejects, so flushes run one after another. */
  let tail: Promise<void> = Promise.resolve()
  let backgroundFlushPending = false
  /** How many flushes in a row have failed. */
  let failures = 0
  /** The endpoint's `Retry-After` from the last failed flush, in milliseconds. */
  let retryAfterMs = 0
  let closing: Promise<void> | undefined

  /**
   * How long to wait before the next background flush: the flush interval,
   * or — while the endpoint keeps failing — an exponential backoff with
   * jitter that also honors the endpoint's `Retry-After`.
   * @returns The delay in milliseconds.
   */
  const nextDelayMs = (): number => {
    if (failures === 0) return flushIntervalMs
    const ceiling = Math.min(
      flushIntervalMs * 2 ** Math.min(failures, 16),
      Math.max(flushIntervalMs, MAX_RETRY_DELAY_MS),
    )
    const backoff = ceiling / 2 + Math.random() * (ceiling / 2)
    return Math.max(backoff, Math.min(retryAfterMs, MAX_RETRY_DELAY_MS))
  }

  /** Arms the flush timer when telemetry is buffered and no timer is pending. */
  const scheduleTimer = (): void => {
    if (closing || timer !== undefined || flushIntervalMs <= 0) return
    if (samples.length === 0 && spans.length === 0) return
    timer = setTimeout(() => {
      timer = undefined
      flushInBackground()
    }, nextDelayMs())
    // Buffered telemetry must never keep a finished process alive.
    timer.unref()
  }

  /**
   * Logs an accepted export that rejected some items or carried a warning —
   * at warn the first time, at debug while the same note repeats.
   * @param label - What was exported (`metric data points` or `spans`).
   * @param result - What the endpoint reported.
   */
  const reportRejection = (label: string, result: OtlpExportResult): void => {
    if (result.rejected === 0 && !result.message) {
      reportedRejections.delete(label)
      return
    }
    const detail = result.message ? `: ${result.message}` : ''
    const line =
      result.rejected > 0
        ? `OpenTelemetry endpoint rejected ${result.rejected} of ${result.sent} ${label}${detail}`
        : `OpenTelemetry endpoint accepted ${result.sent} ${label} with a warning${detail}`
    const note = `${result.rejected > 0}|${result.message ?? ''}`
    if (reportedRejections.get(label) === note) {
      logger.debug(line)
    } else {
      logger.warn(line)
    }
    reportedRejections.set(label, note)
  }

  /**
   * Exports one queue in batches until it is empty or a batch fails.
   * @param queue - The buffered items.
   * @param label - What the items are, for the log.
   * @param send - Exports one batch.
   * @returns How many items were exported.
   */
  const drainQueue = async <T>(
    queue: T[],
    label: string,
    send: (batch: T[]) => Promise<OtlpExportResult>,
  ): Promise<number> => {
    let exported = 0
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize)
      let result: OtlpExportResult
      try {
        result = await send(batch)
      } catch (error) {
        // OTLP allows sending the same data again only after a retryable
        // status or when no answer arrived at all (network error, timeout,
        // configuration not resolved yet). Anything else is dropped: sending
        // a request the endpoint refused once more cannot succeed.
        if (!(error instanceof OpenTelemetryApiError) || error.retryable) {
          // Items recorded while this batch was in flight are already
          // queued behind it, so the buffer can now be over its limit.
          const restored = batch.concat(queue)
          const overflow = Math.max(0, restored.length - maxQueueSize)
          queue.length = 0
          for (const item of restored.slice(overflow)) queue.push(item)
          if (overflow > 0) {
            logger.debug(`OpenTelemetry buffer is full: dropped the ${overflow} oldest ${label}`)
          }
        }
        throw error
      }
      exported += result.sent
      reportRejection(label, result)
    }
    return exported
  }

  /**
   * Exports everything buffered, both signals side by side (an endpoint that
   * refuses one must not hold back the other).
   */
  const drain = async (): Promise<void> => {
    clearTimeout(timer)
    timer = undefined
    try {
      const results = await Promise.allSettled([
        drainQueue(samples, 'metric data points', (batch) => exportMetrics(batch, options)),
        drainQueue(spans, 'spans', (batch) => exportTraces(batch, options)),
      ])
      const failed = results.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      )
      if (failed) {
        const error: unknown = failed.reason
        // Only the first failure in a row logs at warn: an endpoint that is
        // down for an hour must not write a warn line on every attempt.
        const line = `OpenTelemetry export failed: ${describeError(error)}`
        if (failures === 0) {
          logger.warn(line)
        } else {
          logger.debug(line)
        }
        failures += 1
        retryAfterMs = error instanceof OpenTelemetryApiError ? (error.retryAfterMs ?? 0) : 0
        throw error
      }
      const exported = results.reduce(
        (total, result) => total + (result.status === 'fulfilled' ? result.value : 0),
        0,
      )
      if (exported > 0) {
        if (failures > 0) logger.info('OpenTelemetry export recovered')
        failures = 0
        retryAfterMs = 0
      }
    } finally {
      scheduleTimer()
    }
  }

  /**
   * Queues a flush behind any flush already running.
   * @returns A promise for this flush; it rejects when the export fails.
   */
  const flush = (): Promise<void> => {
    const run = tail.then(drain)
    tail = run.catch((_error) => {
      // Intentional: drain() logged and tracked the failure and `run` carries
      // it to the caller; the chain itself stays resolved so the next flush runs.
    })
    return run
  }

  /** Starts a flush nobody awaits (the timer, a full batch), one at a time. */
  const flushInBackground = (): void => {
    if (backgroundFlushPending) return
    backgroundFlushPending = true
    void flush()
      .catch((_error) => {
        // Intentional: drain() logged and tracked the failure, and a
        // background flush has no caller to reject to. The data that may be
        // sent again is back in the buffer for the next attempt.
      })
      .finally(() => {
        backgroundFlushPending = false
      })
  }

  /**
   * Adds items to a buffer, dropping the oldest when it is full.
   * @param queue - The buffer.
   * @param items - The items to add.
   * @param label - What the items are, for the log.
   */
  const enqueue = <T>(queue: T[], items: T[], label: string): void => {
    for (const item of items) queue.push(item)
    const overflow = queue.length - maxQueueSize
    if (overflow > 0) {
      queue.splice(0, overflow)
      logger.debug(`OpenTelemetry buffer is full: dropped the ${overflow} oldest ${label}`)
    }
  }

  /**
   * Buffers the telemetry of one `runAll()`.
   * @param health - The snapshot `runAll()` returns.
   * @param timed - Each check's entry and timing.
   * @param startedMs - When `runAll()` started.
   * @param endedMs - When `runAll()` finished.
   */
  const record = (
    health: SystemHealth,
    timed: TimedEntry[],
    startedMs: number,
    endedMs: number,
  ): void => {
    if (closing) return

    if (options.metrics !== false) {
      const batch: OtlpGaugeSample[] = [
        {
          name: OPENTELEMETRY_HEALTH_STATUS_METRIC,
          description: 'Overall health status: 0 operational, 1 degraded, 2 down.',
          value: OPENTELEMETRY_STATUS_VALUES[health.status],
          valueType: 'int',
          timeUnixMs: endedMs,
        },
      ]
      for (const { entry, latencyMs, endedMs: checkedMs } of timed) {
        const attributes: OtlpAttributes = {
          'molecule.health.check.name': entry.name,
          'molecule.health.check.category': entry.category,
        }
        batch.push(
          {
            name: OPENTELEMETRY_CHECK_STATUS_METRIC,
            description: 'Health check status: 0 operational, 1 degraded, 2 down.',
            value: OPENTELEMETRY_STATUS_VALUES[entry.status],
            valueType: 'int',
            timeUnixMs: checkedMs,
            attributes,
          },
          {
            name: OPENTELEMETRY_CHECK_LATENCY_METRIC,
            description: 'Health check latency.',
            unit: 'ms',
            value: latencyMs,
            timeUnixMs: checkedMs,
            attributes,
          },
        )
      }
      enqueue(samples, batch, 'metric data points')
    }

    if (options.traces !== false) {
      const traceId = generateTraceId()
      const rootSpanId = generateSpanId()
      const batch: OtlpSpanRecord[] = [
        {
          traceId,
          spanId: rootSpanId,
          name: 'health.runAll',
          startTimeUnixMs: startedMs,
          endTimeUnixMs: endedMs,
          attributes: {
            'molecule.health.status': health.status,
            'molecule.health.check.count': timed.length,
          },
          ...(health.status === 'down' ? { status: { code: OTLP_STATUS_CODE_ERROR } } : {}),
        },
      ]
      for (const { entry, latencyMs, startedMs: checkStartedMs, endedMs: checkedMs } of timed) {
        batch.push({
          traceId,
          spanId: generateSpanId(),
          parentSpanId: rootSpanId,
          name: `health.check ${entry.name}`,
          startTimeUnixMs: checkStartedMs,
          endTimeUnixMs: checkedMs,
          attributes: {
            'molecule.health.check.name': entry.name,
            'molecule.health.check.category': entry.category,
            'molecule.health.check.status': entry.status,
            'molecule.health.check.latency_ms': latencyMs,
            'molecule.health.check.message': entry.message,
          },
          ...(entry.status === 'down'
            ? {
                status: {
                  code: OTLP_STATUS_CODE_ERROR,
                  ...(entry.message ? { message: entry.message } : {}),
                },
              }
            : {}),
        })
      }
      enqueue(spans, batch, 'spans')
    }

    // A full batch goes out now. While the endpoint is failing the backoff
    // timer decides when to try again — unless the timer is off
    // (`flushIntervalMs: 0`): then a full batch is the only automatic
    // trigger left, and skipping it would stop exporting for good.
    const batchReady = samples.length >= maxBatchSize || spans.length >= maxBatchSize
    if (batchReady && (failures === 0 || flushIntervalMs === 0)) {
      flushInBackground()
    } else {
      scheduleTimer()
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
      const startedMs = Date.now()
      const now = new Date(startedMs).toISOString()

      const timed = await Promise.all(
        entries.map(async (check): Promise<TimedEntry> => {
          // Time every check at the provider level: the built-in checks
          // self-report `latencyMs`, but a custom check that doesn't would
          // otherwise surface in /status with no latency at all — inconsistent
          // telemetry for the one field a latency regression shows up in.
          const checkStartedMs = Date.now()
          const checkedAt = new Date(checkStartedMs).toISOString()
          let result: CheckResult
          try {
            result = await withTimeout(check.check(), checkTimeoutMs)
          } catch (error) {
            // A throwing check (easy with createCustomCheck) is THAT check's
            // failure, not the snapshot's: report it as 'down' with the thrown
            // message instead of rejecting runAll() — one bad check must not
            // turn the whole /health endpoint into an opaque 500.
            result = {
              status: 'down',
              message: error instanceof Error ? error.message : String(error),
            }
          }
          const checkEndedMs = Date.now()
          const latencyMs = result.latencyMs ?? checkEndedMs - checkStartedMs
          return {
            entry: {
              name: check.name,
              category: check.category,
              checkedAt,
              ...result,
              latencyMs,
            },
            latencyMs,
            startedMs: checkStartedMs,
            endedMs: checkEndedMs,
          }
        }),
      )
      const results = timed.map(({ entry }) => entry)

      const checksMap: Record<string, CheckEntry> = {}
      for (const entry of results) {
        checksMap[entry.name] = entry
      }

      // Compare against the PREVIOUS snapshot (captured before `latest` is
      // overwritten below) so only a status TRANSITION logs at warn. Without
      // this, a /health endpoint polled every 10s with one down dependency
      // emits ~360 identical warn lines/hour — noise that buries the
      // transition that actually matters. A steady-state repeat of an
      // already-reported down/degraded check still logs, at debug.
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
          // Recovered from a down/degraded state — as notable to anyone
          // triaging from logs alone as the original failure was.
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

      logger.debug(`Health checks completed: ${overall} (${results.length} checks)`)

      record(latest, timed, startedMs, Date.now())

      return latest
    },

    getLatest(): SystemHealth | null {
      return latest
    },

    getRegisteredChecks(): string[] {
      return Array.from(checks.keys())
    },

    flush(): Promise<void> {
      return flush()
    },

    shutdown(): Promise<void> {
      closing ??= flush().catch((_error) => {
        // Intentional: drain() logged and tracked the failure. shutdown()
        // runs in signal handlers, where a rejection would crash the process
        // it is trying to stop cleanly, so it always resolves.
      })
      return closing
    },
  }
}

/**
 * The provider implementation: a ready-to-bond instance configured entirely
 * by the `OTEL_*` environment variables.
 */
export const provider: OpenTelemetryMonitoringProvider = createProvider()
