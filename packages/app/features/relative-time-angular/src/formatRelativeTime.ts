/**
 * Formats a date/timestamp as a relative time string ("5 minutes ago",
 * "in 3 days"). Uses the platform `Intl.RelativeTimeFormat` when
 * available, falls back to short-form strings when not.
 *
 * @module
 */

/** Formatting style accepted by {@link formatRelativeTime} and `<RelativeTime>`. */
export type RelativeTimeStyle = 'long' | 'short' | 'narrow' | 'compact'

/**
 * Formats a date, timestamp, or epoch number as a human-readable relative time
 * string (e.g. "5 minutes ago", "in 3 days", or "5m ago" when `style` is `'compact'`).
 * Returns `''` for unparseable or non-finite timestamps.
 *
 * @param input - Date instance, ISO string, or epoch milliseconds.
 * @param now - Reference "now" timestamp (defaults to `Date.now()`).
 * @param locale - BCP 47 locale tag passed to `Intl.RelativeTimeFormat`.
 * @param style - Output width: `'long'` (default), `'short'`, `'narrow'`, or `'compact'` (`"5m ago"`).
 * @returns The formatted relative time string, or `''` if `input` or `now` is invalid.
 */
export function formatRelativeTime(
  input: Date | string | number,
  now: Date | number = Date.now(),
  locale?: string,
  style: RelativeTimeStyle = 'long',
): string {
  const then = typeof input === 'number' ? input : input instanceof Date ? +input : +new Date(input)
  const nowMs = typeof now === 'number' ? now : +now
  if (!Number.isFinite(then) || !Number.isFinite(nowMs)) {
    return ''
  }
  const diffSec = Math.round((then - nowMs) / 1000)
  const abs = Math.abs(diffSec)
  let unit: Intl.RelativeTimeFormatUnit = 'second'
  let value = diffSec
  if (abs >= 31_536_000) {
    unit = 'year'
    value = Math.round(diffSec / 31_536_000)
  } else if (abs >= 2_592_000) {
    unit = 'month'
    value = Math.round(diffSec / 2_592_000)
  } else if (abs >= 604_800) {
    unit = 'week'
    value = Math.round(diffSec / 604_800)
  } else if (abs >= 86_400) {
    unit = 'day'
    value = Math.round(diffSec / 86_400)
  } else if (abs >= 3_600) {
    unit = 'hour'
    value = Math.round(diffSec / 3_600)
  } else if (abs >= 60) {
    unit = 'minute'
    value = Math.round(diffSec / 60)
  }
  const compactUnit = unit === 'second' ? 's' : unit === 'month' ? 'mo' : unit[0]
  if (style === 'compact') {
    if (value === 0) return 'now'
    const n = Math.abs(value)
    return value < 0 ? `${n}${compactUnit} ago` : `in ${n}${compactUnit}`
  }
  try {
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style }).format(value, unit)
  } catch (_error) {
    // Intl.RelativeTimeFormat is unavailable (old runtime or unsupported locale) —
    // the short-form fallback below is intentional and complete; ignoring safe.
    if (value === 0) return 'just now'
    const past = value < 0
    const n = Math.abs(value)
    return past ? `${n}${compactUnit} ago` : `in ${n}${compactUnit}`
  }
}
