/**
 * Metrics bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-metrics-prometheus`) export a `provider`;
 * the application bonds it with `setProvider()` at startup. Application code
 * declares metrics with `counter()`, `gauge()` and `histogram()` and serves
 * `renderMetrics()` to the scraper.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  MetricDefinition,
  MetricsProvider,
  MetricType,
} from './types.js'

/** The bond category metrics providers are registered under. */
export const BOND_TYPE = 'metrics'
expectBond(BOND_TYPE)

/**
 * Binders of every metric declared with `counter()` / `gauge()` /
 * `histogram()`, keyed by kind and definition (so re-declaring an identical
 * metric replaces its entry and the map stays bounded by distinct definitions).
 */
const declaredMetrics = new Map<string, () => unknown>()

/**
 * Registers a metrics provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * Every metric already declared with `counter()`, `gauge()` or `histogram()`
 * is registered on the new provider at once, so an invalid definition fails
 * here, at startup, and unlabeled metrics appear in the scrape (at `0`)
 * before their first use.
 *
 * @param provider - The metrics provider implementation to bond.
 * @throws {Error} If the provider rejects metric definitions declared before
 *   this call (the provider stays bonded; the message lists every rejection).
 */
export const setProvider = (provider: MetricsProvider): void => {
  bond(BOND_TYPE, provider)
  const failures: string[] = []
  for (const bind of declaredMetrics.values()) {
    try {
      bind()
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `The "${provider.name}" metrics provider rejected metrics declared before setProvider():\n` +
        failures.map((failure) => `- ${failure}`).join('\n'),
    )
  }
}

/**
 * Retrieves the bonded metrics provider, or `undefined` when none is bonded.
 * Use `requireProvider()` on paths that must record.
 *
 * @returns The bonded metrics provider, or `undefined`.
 */
export const getProvider = (): MetricsProvider | undefined => {
  return bondGet<MetricsProvider>(BOND_TYPE)
}

/**
 * Checks whether a metrics provider is currently bonded.
 *
 * @returns `true` if a metrics provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded metrics provider, throwing if none is bonded.
 *
 * @returns The bonded metrics provider.
 * @throws {Error} If no metrics provider has been bonded.
 */
export const requireProvider = (): MetricsProvider => {
  try {
    return bondRequire<MetricsProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      'No metrics provider bonded. During startup, before any metric is recorded, call ' +
        "setProvider(provider) from '@molecule/api-metrics' with a bond's provider " +
        "(e.g. `import { provider } from '@molecule/api-metrics-prometheus'`).",
      { cause: error },
    )
  }
}

/**
 * Builds a resolver that returns `create(provider)` for the currently bonded
 * provider, re-creating it only when a different provider is bonded. When a
 * provider is already bonded the metric is created at once, so an invalid
 * definition throws where it is declared; otherwise `setProvider()` creates it.
 *
 * @param type - Metric kind (part of the declaration key).
 * @param def - The definition (part of the declaration key).
 * @param create - Registers the metric on a provider.
 * @returns A function returning the metric on the bonded provider.
 */
const bondedMetric = <T>(
  type: MetricType,
  def: MetricDefinition,
  create: (provider: MetricsProvider) => T,
): (() => T) => {
  let cache: { provider: MetricsProvider; metric: T } | undefined
  const resolve = (): T => {
    const provider = requireProvider()
    if (!cache || cache.provider !== provider) {
      cache = { provider, metric: create(provider) }
    }
    return cache.metric
  }
  if (hasProvider()) resolve()
  declaredMetrics.set(
    JSON.stringify([type, def?.name, def?.help, def?.labelNames, def?.buckets]),
    resolve,
  )
  return resolve
}

/**
 * Declares a counter on the bonded provider.
 *
 * Declare it once, at module scope — even before `setProvider()` runs: it
 * registers on the bonded provider immediately, or when `setProvider()` runs
 * (which then throws for an invalid definition). Recording before any
 * provider is bonded throws.
 *
 * @example
 * ```typescript
 * import { counter } from '@molecule/api-metrics'
 *
 * const signups = counter({
 *   name: 'signups_total',
 *   help: 'Completed signups.',
 *   labelNames: ['plan'],
 * })
 *
 * signups.inc({ plan: 'pro' })
 * ```
 * @param def - Name, help text and optional label names.
 * @returns A counter bound to the bonded provider.
 * @throws {Error} If a provider is bonded and the definition is invalid.
 */
export const counter = (def: MetricDefinition): CounterMetric => {
  const metric = bondedMetric('counter', def, (provider) => provider.counter(def))
  return {
    inc: (labels, value) => metric().inc(labels, value),
    get: (labels) => metric().get(labels),
    reset: () => metric().reset(),
  }
}

/**
 * Declares a gauge on the bonded provider.
 *
 * Declare it once, at module scope — even before `setProvider()` runs: it
 * registers on the bonded provider immediately, or when `setProvider()` runs
 * (which then throws for an invalid definition). Recording before any
 * provider is bonded throws.
 *
 * @example
 * ```typescript
 * import { gauge } from '@molecule/api-metrics'
 *
 * const queueDepth = gauge({ name: 'job_queue_depth', help: 'Jobs waiting.', labelNames: ['queue'] })
 *
 * queueDepth.set(await queue.size(), { queue: 'emails' })
 * ```
 * @param def - Name, help text and optional label names.
 * @returns A gauge bound to the bonded provider.
 * @throws {Error} If a provider is bonded and the definition is invalid.
 */
export const gauge = (def: MetricDefinition): GaugeMetric => {
  const metric = bondedMetric('gauge', def, (provider) => provider.gauge(def))
  return {
    set: (value, labels) => metric().set(value, labels),
    inc: (labels, value) => metric().inc(labels, value),
    dec: (labels, value) => metric().dec(labels, value),
    get: (labels) => metric().get(labels),
    reset: () => metric().reset(),
  }
}

/**
 * Declares a histogram on the bonded provider.
 *
 * Declare it once, at module scope — even before `setProvider()` runs: it
 * registers on the bonded provider immediately, or when `setProvider()` runs
 * (which then throws for an invalid definition). Recording before any
 * provider is bonded throws.
 *
 * @example
 * ```typescript
 * import { histogram } from '@molecule/api-metrics'
 *
 * const renderSeconds = histogram({
 *   name: 'pdf_render_duration_seconds',
 *   help: 'Time to render a PDF.',
 *   buckets: [0.1, 0.5, 1, 5, 15],
 * })
 *
 * const end = renderSeconds.startTimer()
 * await renderPdf(doc)
 * end()
 * ```
 * @param def - Name, help text, optional label names and optional buckets.
 * @returns A histogram bound to the bonded provider.
 * @throws {Error} If a provider is bonded and the definition is invalid.
 */
export const histogram = (def: MetricDefinition): HistogramMetric => {
  const metric = bondedMetric('histogram', def, (provider) => provider.histogram(def))
  return {
    observe: (value, labels) => metric().observe(value, labels),
    startTimer: (labels) => metric().startTimer(labels),
    get: (labels) => metric().get(labels),
    reset: () => metric().reset(),
  }
}

/**
 * Renders every metric registered on the bonded provider as exposition text.
 * Serve it with `requireProvider().contentType` as the `Content-Type`.
 *
 * @returns The exposition text.
 * @throws {Error} If no metrics provider has been bonded.
 */
export const renderMetrics = (): string => {
  return requireProvider().render()
}

/**
 * Resets every metric on the bonded provider to zero, keeping registrations
 * (use between tests).
 *
 * @throws {Error} If no metrics provider has been bonded.
 */
export const resetMetrics = (): void => {
  requireProvider().reset()
}
