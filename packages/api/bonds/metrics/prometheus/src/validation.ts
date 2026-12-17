/**
 * Validation of metric definitions, provider config and recorded values.
 *
 * Every error names the offending metric, what was wrong and how to fix it.
 *
 * @module
 */

import type { MetricType } from '@molecule/api-metrics'

import { DEFAULT_BUCKETS, LABEL_NAME_PATTERN, METRIC_NAME_PATTERN } from './constants.js'
import type { ExpositionFormat } from './types.js'

/**
 * Describes a value for an error message (`number -1`, `string "x"`, `object`).
 *
 * @param value - Any value.
 * @returns A short description.
 */
export const describeValue = (value: unknown): string => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return `number ${value}`
  if (typeof value === 'string') return `string ${JSON.stringify(value)}`
  return typeof value
}

/**
 * Validates a full (prefixed) metric name.
 *
 * @param name - The metric name including any provider prefix.
 * @returns The name.
 * @throws {TypeError} If the name is not a valid Prometheus metric name.
 */
export const assertMetricName = (name: unknown): string => {
  if (typeof name !== 'string' || !METRIC_NAME_PATTERN.test(name)) {
    throw new TypeError(
      `Invalid metric name ${describeValue(name)}: use ASCII letters, digits, "_" and ":", not ` +
        `starting with a digit (${String(METRIC_NAME_PATTERN)}), e.g. "http_requests_total".`,
    )
  }
  return name
}

/**
 * Validates the provider-wide metric name prefix.
 *
 * @param prefix - The configured prefix (may be empty).
 * @returns The prefix.
 * @throws {TypeError} If the prefix cannot start a valid metric name.
 */
export const assertPrefix = (prefix: unknown): string => {
  if (prefix === '') return prefix
  if (typeof prefix !== 'string' || !METRIC_NAME_PATTERN.test(prefix)) {
    throw new TypeError(
      `Invalid metric prefix ${describeValue(prefix)}: use ASCII letters, digits, "_" and ":", ` +
        `not starting with a digit, e.g. "myapp_".`,
    )
  }
  return prefix
}

/**
 * Validates one label name.
 *
 * @param owner - What declares the label (for the error message).
 * @param name - The label name.
 * @param reserveLe - Whether `le` is reserved (histograms and default labels).
 * @returns The label name.
 * @throws {TypeError} If the label name is invalid or reserved.
 */
export const assertLabelName = (owner: string, name: unknown, reserveLe: boolean): string => {
  if (typeof name !== 'string' || !LABEL_NAME_PATTERN.test(name)) {
    throw new TypeError(
      `${owner}: invalid label name ${describeValue(name)}. Use ASCII letters, digits and "_", ` +
        `not starting with a digit (${String(LABEL_NAME_PATTERN)}).`,
    )
  }
  if (name.startsWith('__')) {
    throw new TypeError(
      `${owner}: label name "${name}" starts with "__", which Prometheus reserves for internal ` +
        `use. Rename it.`,
    )
  }
  if (reserveLe && name === 'le') {
    throw new TypeError(
      `${owner}: label name "le" is reserved for histogram bucket bounds. Rename it ` +
        `(e.g. "limit").`,
    )
  }
  return name
}

/**
 * Validates a metric's declared label names.
 *
 * @param metricName - Full metric name.
 * @param type - Metric kind (`le` is reserved on histograms).
 * @param labelNames - Declared label names, if any.
 * @param defaultLabelNames - Provider default label names, which a metric may not redeclare.
 * @returns A frozen copy of the label names.
 * @throws {TypeError} If `labelNames` is not an array or a name is invalid, duplicated or a default label.
 */
export const assertLabelNames = (
  metricName: string,
  type: MetricType,
  labelNames: unknown,
  defaultLabelNames: ReadonlySet<string>,
): readonly string[] => {
  if (labelNames === undefined) return Object.freeze([])
  if (!Array.isArray(labelNames)) {
    throw new TypeError(
      `Metric "${metricName}": labelNames must be an array of label names, got ` +
        `${describeValue(labelNames)}.`,
    )
  }
  const owner = `Metric "${metricName}"`
  const seen = new Set<string>()
  for (const raw of labelNames) {
    const name = assertLabelName(owner, raw, type === 'histogram')
    if (seen.has(name)) {
      throw new TypeError(`${owner}: label name "${name}" is declared twice in labelNames.`)
    }
    if (defaultLabelNames.has(name)) {
      throw new TypeError(
        `${owner}: label "${name}" is already a provider default label (defaultLabels), which ` +
          `every series carries. Remove it from labelNames or from defaultLabels.`,
      )
    }
    seen.add(name)
  }
  return Object.freeze([...seen])
}

/**
 * Validates help text.
 *
 * @param metricName - Full metric name.
 * @param help - The help text.
 * @returns The help text.
 * @throws {TypeError} If the help text is missing or blank.
 */
export const assertHelp = (metricName: string, help: unknown): string => {
  if (typeof help !== 'string' || help.trim() === '') {
    throw new TypeError(
      `Metric "${metricName}": help must be a non-empty description of what the metric ` +
        `measures, got ${describeValue(help)}.`,
    )
  }
  return help
}

/**
 * Validates histogram buckets and returns them sorted ascending (default
 * buckets when none are given). `+Inf` is not listed: it is always added.
 *
 * @param metricName - Full metric name.
 * @param buckets - Declared buckets, if any.
 * @returns A frozen, ascending copy of the buckets.
 * @throws {TypeError} If `buckets` is not an array or holds a non-finite or duplicate bound.
 */
export const normalizeBuckets = (metricName: string, buckets: unknown): readonly number[] => {
  if (buckets === undefined) return DEFAULT_BUCKETS
  if (!Array.isArray(buckets)) {
    throw new TypeError(
      `Histogram "${metricName}": buckets must be an array of finite numbers, got ` +
        `${describeValue(buckets)}.`,
    )
  }
  const sorted: number[] = []
  for (const bound of buckets) {
    if (typeof bound !== 'number' || !Number.isFinite(bound)) {
      throw new TypeError(
        `Histogram "${metricName}": every bucket bound must be a finite number, got ` +
          `${describeValue(bound)}. "+Inf" is added automatically — do not list it.`,
      )
    }
    sorted.push(bound)
  }
  sorted.sort((a, b) => a - b)
  for (let i = 1; i < sorted.length; i += 1) {
    if (sorted[i] === sorted[i - 1]) {
      throw new TypeError(`Histogram "${metricName}": bucket bound ${sorted[i]} is listed twice.`)
    }
  }
  return Object.freeze(sorted)
}

/**
 * Validates provider default labels.
 *
 * @param defaultLabels - Configured default labels, if any.
 * @returns Frozen name / value pairs in declaration order.
 * @throws {TypeError} If a name is invalid or reserved, or a value is not a string.
 */
export const normalizeDefaultLabels = (
  defaultLabels: unknown,
): readonly (readonly [string, string])[] => {
  if (defaultLabels === undefined) return Object.freeze([])
  if (defaultLabels === null || typeof defaultLabels !== 'object' || Array.isArray(defaultLabels)) {
    throw new TypeError(
      `defaultLabels must be an object of label name → string value, got ` +
        `${describeValue(defaultLabels)}.`,
    )
  }
  const pairs = Object.entries(defaultLabels).map(([name, value]) => {
    assertLabelName('defaultLabels', name, true)
    if (typeof value !== 'string') {
      throw new TypeError(
        `defaultLabels: value of "${name}" must be a string, got ${describeValue(value)}.`,
      )
    }
    return Object.freeze([name, value] as const)
  })
  return Object.freeze(pairs)
}

/**
 * Validates the exposition format.
 *
 * @param format - The configured format.
 * @returns The format.
 * @throws {TypeError} If the format is not `'prometheus'` or `'openmetrics'`.
 */
export const assertFormat = (format: unknown): ExpositionFormat => {
  if (format !== 'prometheus' && format !== 'openmetrics') {
    throw new TypeError(
      `format must be 'prometheus' or 'openmetrics', got ${describeValue(format)}.`,
    )
  }
  return format
}

/**
 * Validates the per-metric series cap.
 *
 * @param max - The configured cap.
 * @returns The cap.
 * @throws {TypeError} If the cap is not a positive integer or `Infinity`.
 */
export const assertMaxSeries = (max: unknown): number => {
  if (max === Infinity || (typeof max === 'number' && Number.isSafeInteger(max) && max > 0)) {
    return max
  }
  throw new TypeError(
    `maxSeriesPerMetric must be a positive integer (or Infinity to disable the cap), got ` +
      `${describeValue(max)}.`,
  )
}

/**
 * Validates a recorded value.
 *
 * @param metricName - Full metric name.
 * @param signature - The method signature, named in the error (e.g. `'set(value, labels?)'`).
 * @param value - The value passed.
 * @returns The value.
 * @throws {TypeError} If the value is not a finite number.
 */
export const assertFiniteValue = (
  metricName: string,
  signature: string,
  value: unknown,
): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(
      `Metric "${metricName}": ${signature} needs a finite number, got ${describeValue(value)}.`,
    )
  }
  return value
}
