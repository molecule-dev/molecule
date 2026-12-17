/**
 * Prometheus metrics provider: an in-process registry rendered as Prometheus
 * text 0.0.4 or OpenMetrics 1.0.
 *
 * @module
 */

import type {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  MetricDefinition,
  MetricType,
} from '@molecule/api-metrics'

import {
  DEFAULT_MAX_SERIES_PER_METRIC,
  OPENMETRICS_CONTENT_TYPE,
  PROMETHEUS_CONTENT_TYPE,
} from './constants.js'
import { escapeHelp } from './format.js'
import {
  buildCounter,
  buildGauge,
  buildHistogram,
  type BuiltMetric,
  exposedNames,
  familyName,
  type MetricContext,
} from './metrics.js'
import type { PrometheusMetricsProvider, PrometheusProviderConfig } from './types.js'
import {
  assertFormat,
  assertHelp,
  assertLabelNames,
  assertMaxSeries,
  assertMetricName,
  assertPrefix,
  describeValue,
  normalizeBuckets,
  normalizeDefaultLabels,
} from './validation.js'

/** A metric of any kind. */
type AnyMetric = CounterMetric | GaugeMetric | HistogramMetric

/** One registered metric. */
interface Registration {
  readonly type: MetricType
  readonly name: string
  readonly help: string
  readonly labelNames: readonly string[]
  readonly buckets: readonly number[] | undefined
  readonly built: BuiltMetric<AnyMetric>
}

/** The parts of a definition two registrations of one name must agree on. */
type Shape = Pick<Registration, 'type' | 'help' | 'labelNames' | 'buckets'>

/**
 * Lists how a new definition differs from an existing registration.
 *
 * @param existing - The registered metric.
 * @param next - The new definition, validated.
 * @returns Human-readable differences (empty when identical).
 */
const differences = (existing: Shape, next: Shape): string[] => {
  const found: string[] = []
  if (existing.type !== next.type) found.push(`kind (${existing.type} vs ${next.type})`)
  if (existing.help !== next.help) {
    found.push(`help (${JSON.stringify(existing.help)} vs ${JSON.stringify(next.help)})`)
  }
  const sortedLabels = (labels: readonly string[]): string => JSON.stringify([...labels].sort())
  if (sortedLabels(existing.labelNames) !== sortedLabels(next.labelNames)) {
    found.push(
      `labelNames (${JSON.stringify(existing.labelNames)} vs ${JSON.stringify(next.labelNames)})`,
    )
  }
  if (JSON.stringify(existing.buckets) !== JSON.stringify(next.buckets)) {
    found.push(`buckets (${JSON.stringify(existing.buckets)} vs ${JSON.stringify(next.buckets)})`)
  }
  return found
}

/**
 * Creates an in-process Prometheus metrics provider.
 *
 * Each call returns an independent registry; bond one with `setProvider()`
 * from `@molecule/api-metrics`, or use the ready-made {@link provider}.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-metrics'
 * import { createProvider } from '@molecule/api-metrics-prometheus'
 *
 * setProvider(createProvider({ prefix: 'shop_', defaultLabels: { service: 'api' } }))
 * ```
 * @param config - Optional prefix, default labels, format and series cap.
 * @returns A provider implementing `MetricsProvider`.
 * @throws {TypeError} If the config is invalid.
 */
export const createProvider = (
  config: PrometheusProviderConfig = {},
): PrometheusMetricsProvider => {
  const format = assertFormat(config.format ?? 'prometheus')
  const prefix = assertPrefix(config.prefix ?? '')
  const defaultLabels = normalizeDefaultLabels(config.defaultLabels)
  const defaultLabelNames = new Set(defaultLabels.map(([name]) => name))
  const maxSeries = assertMaxSeries(config.maxSeriesPerMetric ?? DEFAULT_MAX_SERIES_PER_METRIC)

  /** Every metric in registration order (render order). */
  const registrations = new Map<string, Registration>()
  const counters = new Map<string, BuiltMetric<CounterMetric>>()
  const gauges = new Map<string, BuiltMetric<GaugeMetric>>()
  const histograms = new Map<string, BuiltMetric<HistogramMetric>>()
  /** Exposition name → the metric that emits it. */
  const exposedBy = new Map<string, string>()

  const register = <M extends AnyMetric>(
    type: MetricType,
    def: MetricDefinition,
    sameKind: Map<string, BuiltMetric<M>>,
    build: (ctx: MetricContext, buckets: readonly number[]) => BuiltMetric<M>,
  ): M => {
    if (def === null || typeof def !== 'object') {
      throw new TypeError(
        `${type}() needs a definition object { name, help, labelNames? }, got ${describeValue(def)}.`,
      )
    }
    // Check the bare name first: with a prefix, `prefix + undefined` would read as valid.
    if (typeof def.name !== 'string') assertMetricName(def.name)
    const name = assertMetricName(prefix + def.name)
    const shape: Shape = {
      type,
      help: assertHelp(name, def.help),
      labelNames: assertLabelNames(name, type, def.labelNames, defaultLabelNames),
      buckets: type === 'histogram' ? normalizeBuckets(name, def.buckets) : undefined,
    }

    const existing = registrations.get(name)
    if (existing) {
      const diff = differences(existing, shape)
      if (diff.length > 0) {
        throw new Error(
          `Metric "${name}" is already registered with a different definition: ` +
            `${diff.join('; ')}. A metric name has exactly one definition — reuse the existing ` +
            `metric (declare it once in a shared module) or pick another name.`,
        )
      }
    }
    // Identical definition (same kind) → the metric already registered under this name.
    const registered = sameKind.get(name)
    if (registered) return registered.metric

    const names = exposedNames(type, name, format)
    for (const exposed of names) {
      const owner = exposedBy.get(exposed)
      if (owner !== undefined) {
        throw new Error(
          `Metric "${name}" would emit "${exposed}", which metric "${owner}" already emits, so ` +
            `the scrape would hold colliding series. Rename one of them.`,
        )
      }
    }

    const built = build(
      { name, labelNames: shape.labelNames, defaultLabels, maxSeries },
      shape.buckets ?? [],
    )
    sameKind.set(name, built)
    registrations.set(name, { ...shape, name, built })
    for (const exposed of names) exposedBy.set(exposed, name)
    return built.metric
  }

  return {
    name: 'prometheus',
    format,
    contentType: format === 'openmetrics' ? OPENMETRICS_CONTENT_TYPE : PROMETHEUS_CONTENT_TYPE,
    counter: (def) => register('counter', def, counters, (ctx) => buildCounter(ctx)),
    gauge: (def) => register('gauge', def, gauges, (ctx) => buildGauge(ctx)),
    histogram: (def) => {
      return register('histogram', def, histograms, (ctx, buckets) => buildHistogram(ctx, buckets))
    },

    render: () => {
      const lines: string[] = []
      for (const registration of registrations.values()) {
        const family = familyName(registration.type, registration.name, format)
        lines.push(`# HELP ${family} ${escapeHelp(registration.help, format)}`)
        lines.push(`# TYPE ${family} ${registration.type}`)
        lines.push(...registration.built.samples(format))
      }
      if (format === 'openmetrics') lines.push('# EOF')
      return lines.length > 0 ? `${lines.join('\n')}\n` : ''
    },

    reset: () => {
      for (const registration of registrations.values()) registration.built.reset()
    },
  }
}

/**
 * Ready-made provider: Prometheus text format, no prefix, no default labels.
 *
 * @example
 * ```typescript
 * import { setProvider } from '@molecule/api-metrics'
 * import { provider } from '@molecule/api-metrics-prometheus'
 *
 * setProvider(provider)
 * ```
 */
export const provider: PrometheusMetricsProvider = createProvider()
