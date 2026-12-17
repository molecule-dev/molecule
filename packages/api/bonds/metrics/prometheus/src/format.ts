/**
 * Exposition-text formatting: escaping, number rendering and label sets.
 *
 * Label values are escaped so an untrusted value can never close the quoted
 * string or start a new line, which would let it inject fake samples into
 * the scrape.
 *
 * @module
 */

import type { ExpositionFormat } from './types.js'

/**
 * Escapes a label value for both text formats: backslash, double quote and
 * line feed become `\\`, `\"` and `\n`.
 *
 * @param value - Raw label value.
 * @returns The escaped value, safe inside `label="…"`.
 */
export const escapeLabelValue = (value: string): string => {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n')
}

/**
 * Escapes `# HELP` text. Prometheus 0.0.4 escapes backslash and line feed;
 * OpenMetrics also escapes the double quote.
 *
 * @param help - Raw help text.
 * @param format - Exposition format being rendered.
 * @returns The escaped help text, guaranteed to stay on one line.
 */
export const escapeHelp = (help: string, format: ExpositionFormat): string => {
  const escaped = help.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
  return format === 'openmetrics' ? escaped.replaceAll('"', '\\"') : escaped
}

/**
 * Renders a sample value (`+Inf`, `-Inf` and `NaN` spelled as the formats require).
 *
 * @param value - Sample value.
 * @returns The value as exposition text.
 */
export const formatSampleValue = (value: number): string => {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return '+Inf'
  if (value === -Infinity) return '-Inf'
  return String(value)
}

/**
 * Renders a histogram bucket bound for the `le` label. OpenMetrics wants the
 * canonical float spelling (`1.0`, not `1`).
 *
 * @param bound - Finite bucket upper bound.
 * @param format - Exposition format being rendered.
 * @returns The bound as `le` label text.
 */
export const formatBucketBound = (bound: number, format: ExpositionFormat): string => {
  if (format === 'openmetrics' && Number.isInteger(bound) && Math.abs(bound) < 1e21) {
    return bound.toFixed(1)
  }
  return String(bound)
}

/**
 * Renders `{name="value",…}` for a series, omitting labels whose value is
 * empty (an empty label value means "label absent" in both formats).
 *
 * @param pairs - Label name / raw value pairs, in output order.
 * @returns The label set, or `''` when no label has a value.
 */
export const formatLabelSet = (pairs: readonly (readonly [string, string])[]): string => {
  const rendered = pairs
    .filter(([, value]) => value !== '')
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`)
  return rendered.length > 0 ? `{${rendered.join(',')}}` : ''
}
