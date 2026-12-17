/**
 * In-process counter, gauge and histogram implementations and their
 * exposition samples.
 *
 * @module
 */

import { getLogger } from '@molecule/api-bond'
import type {
  CounterMetric,
  GaugeMetric,
  HistogramMetric,
  HistogramSnapshot,
  MetricType,
} from '@molecule/api-metrics'

import { formatBucketBound, formatLabelSet, formatSampleValue } from './format.js'
import type { ExpositionFormat } from './types.js'
import { assertFiniteValue, describeValue } from './validation.js'

/** Bonded logger (falls back to console) for the series-cap warning. */
const logger = getLogger()

/** Label name / raw value pairs in output order. */
type LabelPairs = readonly (readonly [string, string])[]

/**
 * What a metric implementation needs from its registration.
 */
export interface MetricContext {
  /** Full (prefixed) metric name. */
  readonly name: string
  /** Declared label names, in declaration order. */
  readonly labelNames: readonly string[]
  /** Provider default labels appended to every series. */
  readonly defaultLabels: LabelPairs
  /** Cap on distinct label sets. */
  readonly maxSeries: number
}

/**
 * A metric implementation plus the hooks the provider renders and resets it with.
 */
export interface BuiltMetric<M> {
  /** The public metric handle. */
  readonly metric: M
  /** Sample lines (no `# HELP` / `# TYPE`) in the given format. */
  readonly samples: (format: ExpositionFormat) => string[]
  /** Removes every series. */
  readonly reset: () => void
}

/** One stored series: its label values (in `labelNames` order) and its state. */
interface Series<S> {
  readonly values: readonly string[]
  readonly state: S
}

/** Series storage for one metric. */
interface SeriesStore<S> {
  /** Returns the series state for `labels`, creating it; `undefined` when the cap dropped it. */
  upsert(labels: unknown): S | undefined
  /** Returns the series state for `labels` without creating it. */
  peek(labels: unknown): S | undefined
  /** Series to render (a zero series for an unlabeled metric never recorded). */
  rows(): Series<S>[]
  /** Removes every series. */
  clear(): void
}

/** Mutable state of a counter or gauge series. */
interface ValueState {
  value: number
}

/** Mutable state of a histogram series (`counts` per bucket, NOT cumulative; last is `+Inf`). */
interface HistogramState {
  counts: number[]
  sum: number
  count: number
}

/**
 * Converts one label value to text: `undefined` / `null` is the empty string
 * (label absent), numbers and booleans are stringified.
 *
 * @param ctx - The metric.
 * @param name - The label name.
 * @param value - The value given.
 * @returns The label value text.
 * @throws {TypeError} If the value is an object, function or symbol.
 */
const labelValueText = (ctx: MetricContext, name: string, value: unknown): string => {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value)
  }
  throw new TypeError(
    `Metric "${ctx.name}": label "${name}" must be a string, got ${describeValue(value)}.`,
  )
}

/**
 * Resolves a labels argument into values in `labelNames` order. Unknown
 * label names throw so a typo fails at the call instead of silently
 * creating a different series.
 *
 * @param ctx - The metric.
 * @param labels - The labels argument as passed.
 * @returns One value per declared label (`''` for labels left out).
 * @throws {TypeError} If `labels` is not an object, names an undeclared label or holds a non-string value.
 */
export const resolveLabelValues = (ctx: MetricContext, labels: unknown): string[] => {
  if (labels === undefined || labels === null) return ctx.labelNames.map(() => '')
  if (typeof labels !== 'object' || Array.isArray(labels)) {
    throw new TypeError(
      `Metric "${ctx.name}": labels must be an object of label name → string value, got ` +
        `${describeValue(labels)}. inc(labels?, value?) and dec(labels?, value?) take the labels ` +
        `FIRST (inc(undefined, 5) for an unlabeled metric); set(value, labels?) and ` +
        `observe(value, labels?) take the value first.`,
    )
  }
  const given = new Map<string, unknown>(Object.entries(labels))
  for (const name of given.keys()) {
    if (ctx.labelNames.includes(name)) continue
    const quoted = JSON.stringify(name)
    throw new TypeError(
      ctx.labelNames.length === 0
        ? `Metric "${ctx.name}" declares no labels but was given label ${quoted}. Add ` +
            `labelNames: [${quoted}] where the metric is defined, or record without labels.`
        : `Metric "${ctx.name}" has no label ${quoted} (labelNames: ` +
            `${ctx.labelNames.map((declared) => JSON.stringify(declared)).join(', ')}). Add it ` +
            `to labelNames where the metric is defined, or drop it from this call.`,
    )
  }
  return ctx.labelNames.map((name) => labelValueText(ctx, name, given.get(name)))
}

/**
 * Creates the series storage of one metric.
 *
 * @param ctx - The metric.
 * @param createState - Creates the zero state of a new series.
 * @returns The series store.
 */
const createSeriesStore = <S>(ctx: MetricContext, createState: () => S): SeriesStore<S> => {
  const series = new Map<string, Series<S>>()
  let warned = false
  return {
    upsert: (labels: unknown): S | undefined => {
      const values = resolveLabelValues(ctx, labels)
      const key = JSON.stringify(values)
      const existing = series.get(key)
      if (existing) return existing.state
      if (series.size >= ctx.maxSeries) {
        if (!warned) {
          warned = true
          logger.warn(
            `@molecule/api-metrics-prometheus: metric "${ctx.name}" reached ${ctx.maxSeries} ` +
              `distinct label sets (maxSeriesPerMetric); new label sets are dropped. A label is ` +
              `carrying unbounded values (IDs, raw URLs, user input): record a bounded value ` +
              `such as a route template instead.`,
          )
        }
        return undefined
      }
      const state = createState()
      series.set(key, { values, state })
      return state
    },
    peek: (labels: unknown): S | undefined => {
      return series.get(JSON.stringify(resolveLabelValues(ctx, labels)))?.state
    },
    rows: (): Series<S>[] => {
      if (series.size === 0 && ctx.labelNames.length === 0) {
        return [{ values: [], state: createState() }]
      }
      return [...series.values()]
    },
    clear: (): void => {
      series.clear()
      warned = false
    },
  }
}

/**
 * Label pairs of a series: its declared labels, then the provider defaults.
 *
 * @param ctx - The metric.
 * @param values - The series' label values in `labelNames` order.
 * @returns The pairs in output order.
 */
const seriesPairs = (ctx: MetricContext, values: readonly string[]): LabelPairs => {
  return [
    ...ctx.labelNames.map((name, index): readonly [string, string] => [name, values[index] ?? '']),
    ...ctx.defaultLabels,
  ]
}

/**
 * Family name a metric is announced under in `# HELP` / `# TYPE`. OpenMetrics
 * names a counter family without its `_total` suffix.
 *
 * @param type - Metric kind.
 * @param name - Full metric name.
 * @param format - Exposition format.
 * @returns The family name.
 */
export const familyName = (type: MetricType, name: string, format: ExpositionFormat): string => {
  const suffix = '_total'
  if (format === 'openmetrics' && type === 'counter' && name.endsWith(suffix)) {
    const family = name.slice(0, -suffix.length)
    if (family !== '') return family
  }
  return name
}

/**
 * Every sample / family name a metric puts in the exposition, used to refuse
 * two metrics whose output would collide (e.g. a counter `latency_count`
 * beside a histogram `latency`).
 *
 * @param type - Metric kind.
 * @param name - Full metric name.
 * @param format - Exposition format.
 * @returns The names the metric exposes.
 */
export const exposedNames = (
  type: MetricType,
  name: string,
  format: ExpositionFormat,
): string[] => {
  if (type === 'histogram') return [name, `${name}_bucket`, `${name}_sum`, `${name}_count`]
  if (type === 'counter' && format === 'openmetrics') {
    const family = familyName(type, name, format)
    return [family, `${family}_total`]
  }
  return [name]
}

/**
 * Builds a counter.
 *
 * @param ctx - The metric registration.
 * @returns The counter and its render / reset hooks.
 */
export const buildCounter = (ctx: MetricContext): BuiltMetric<CounterMetric> => {
  const store = createSeriesStore(ctx, (): ValueState => ({ value: 0 }))
  return {
    metric: {
      inc: (labels, value = 1) => {
        const amount = assertFiniteValue(ctx.name, 'inc(labels?, value?)', value)
        if (amount < 0) {
          throw new RangeError(
            `Counter "${ctx.name}" can only go up: inc() got ${amount}. Use a gauge for a value ` +
              `that also goes down.`,
          )
        }
        const state = store.upsert(labels)
        if (state) state.value += amount
      },
      get: (labels) => store.peek(labels)?.value ?? 0,
      reset: () => store.clear(),
    },
    samples: (format) => {
      const sampleName =
        format === 'openmetrics' ? `${familyName('counter', ctx.name, format)}_total` : ctx.name
      return store
        .rows()
        .map(
          ({ values, state }) =>
            `${sampleName}${formatLabelSet(seriesPairs(ctx, values))} ${formatSampleValue(state.value)}`,
        )
    },
    reset: () => store.clear(),
  }
}

/**
 * Builds a gauge.
 *
 * @param ctx - The metric registration.
 * @returns The gauge and its render / reset hooks.
 */
export const buildGauge = (ctx: MetricContext): BuiltMetric<GaugeMetric> => {
  const store = createSeriesStore(ctx, (): ValueState => ({ value: 0 }))
  const add = (labels: unknown, amount: number): void => {
    const state = store.upsert(labels)
    if (state) state.value += amount
  }
  return {
    metric: {
      set: (value, labels) => {
        const next = assertFiniteValue(ctx.name, 'set(value, labels?)', value)
        const state = store.upsert(labels)
        if (state) state.value = next
      },
      inc: (labels, value = 1) => {
        add(labels, assertFiniteValue(ctx.name, 'inc(labels?, value?)', value))
      },
      dec: (labels, value = 1) => {
        add(labels, -assertFiniteValue(ctx.name, 'dec(labels?, value?)', value))
      },
      get: (labels) => store.peek(labels)?.value ?? 0,
      reset: () => store.clear(),
    },
    samples: () => {
      return store
        .rows()
        .map(
          ({ values, state }) =>
            `${ctx.name}${formatLabelSet(seriesPairs(ctx, values))} ${formatSampleValue(state.value)}`,
        )
    },
    reset: () => store.clear(),
  }
}

/**
 * Builds a histogram.
 *
 * @param ctx - The metric registration.
 * @param buckets - Validated, ascending bucket upper bounds (without `+Inf`).
 * @returns The histogram and its render / reset hooks.
 */
export const buildHistogram = (
  ctx: MetricContext,
  buckets: readonly number[],
): BuiltMetric<HistogramMetric> => {
  const store = createSeriesStore(ctx, (): HistogramState => ({
    counts: new Array<number>(buckets.length + 1).fill(0),
    sum: 0,
    count: 0,
  }))

  const record = (value: unknown, labels: unknown, signature: string): number => {
    const observed = assertFiniteValue(ctx.name, signature, value)
    const state = store.upsert(labels)
    if (state) {
      let index = 0
      while (index < buckets.length && observed > buckets[index]) index += 1
      state.counts[index] += 1
      state.sum += observed
      state.count += 1
    }
    return observed
  }

  const snapshot = (state: HistogramState | undefined): HistogramSnapshot => {
    const cumulativeCounts: Record<string, number> = {}
    let cumulative = 0
    buckets.forEach((bound, index) => {
      cumulative += state?.counts[index] ?? 0
      cumulativeCounts[String(bound)] = cumulative
    })
    cumulativeCounts['+Inf'] = state?.count ?? 0
    return { count: state?.count ?? 0, sum: state?.sum ?? 0, buckets: cumulativeCounts }
  }

  return {
    metric: {
      observe: (value, labels) => {
        record(value, labels, 'observe(value, labels?)')
      },
      startTimer: (labels) => {
        // Resolve now so a bad label throws where the timer starts, not when it ends.
        resolveLabelValues(ctx, labels)
        const startedAt = performance.now()
        return (endLabels) => {
          resolveLabelValues(ctx, endLabels)
          const seconds = (performance.now() - startedAt) / 1000
          return record(seconds, { ...labels, ...endLabels }, 'startTimer(labels?)')
        }
      },
      get: (labels) => snapshot(store.peek(labels)),
      reset: () => store.clear(),
    },
    samples: (format) => {
      return store.rows().flatMap(({ values, state }) => {
        const pairs = seriesPairs(ctx, values)
        const labelSet = formatLabelSet(pairs)
        const lines: string[] = []
        let cumulative = 0
        buckets.forEach((bound, index) => {
          cumulative += state.counts[index]
          const le = formatBucketBound(bound, format)
          lines.push(
            `${ctx.name}_bucket${formatLabelSet([...pairs, ['le', le]])} ${formatSampleValue(cumulative)}`,
          )
        })
        lines.push(
          `${ctx.name}_bucket${formatLabelSet([...pairs, ['le', '+Inf']])} ${formatSampleValue(state.count)}`,
          `${ctx.name}_sum${labelSet} ${formatSampleValue(state.sum)}`,
          `${ctx.name}_count${labelSet} ${formatSampleValue(state.count)}`,
        )
        return lines
      })
    },
    reset: () => store.clear(),
  }
}
