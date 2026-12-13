/**
 * Date and time utilities for molecule.dev frontend applications.
 *
 * @module
 */

/** One minute in milliseconds. */
const MINUTE = 60000
/** One hour in milliseconds. */
const HOUR = 3600000
/** One day in milliseconds. */
const DAY = 86400000
/** One week in milliseconds. */
const WEEK = 604800000
/** One year in milliseconds (365.25 days). */
const YEAR = 31557600000

/** Unit buckets returned by {@link getRelativeTimeParts}. */
export type RelativeTimeUnit = 'justNow' | 'minute' | 'hour' | 'day' | 'week' | 'year'

/** Structured elapsed-time breakdown returned by {@link getRelativeTimeParts}. */
export interface RelativeTimeParts {
  /** Largest bucket describing the elapsed duration. */
  unit: RelativeTimeUnit
  /** Rounded count in `unit` (`0` when `unit === 'justNow'`). */
  count: number
}

/**
 * Custom translator passed to {@link TimeAgoOptions.t} for localized formatting.
 *
 * @param unit - Relative time unit bucket (`'justNow'`, `'minute'`, `'hour'`, `'day'`, `'week'`, `'year'`).
 * @param count - Rounded unit count (`0` for `'justNow'`).
 * @param options - Formatting flags (`{ abbreviate }`).
 * @returns Localized relative time string.
 */
export type TimeAgoTranslator = (
  unit: RelativeTimeUnit,
  count: number,
  options: { abbreviate: boolean },
) => string

/** Options for {@link timeAgo}. */
export interface TimeAgoOptions {
  /** Use short suffixes (`m`, `h`, `d`, `w`, `y`) instead of full words. Defaults to `false`. */
  abbreviate?: boolean
  /** Reference "now" timestamp (Unix ms or `Date`). Defaults to `Date.now()`. */
  now?: number | Date
  /** String returned when `time` cannot be parsed into a finite date. Defaults to `''`. */
  invalidFallback?: string
  /** Optional localization callback receiving `(unit, count, { abbreviate })`. */
  t?: TimeAgoTranslator
}

/**
 * Parses a timestamp and computes the structured elapsed `{ unit, count }`
 * relative to `now`, or `null` when either timestamp is invalid/non-finite.
 *
 * Useful when an application formats relative timestamps through its own i18n
 * dictionary without duplicating duration-threshold math.
 *
 * @param time - Timestamp as Unix ms, ISO date string, or `Date`.
 * @param now - Optional reference timestamp (defaults to `Date.now()`).
 * @returns `{ unit, count }` or `null` for unparseable dates.
 */
export const getRelativeTimeParts = (
  time: number | string | Date,
  now?: number | Date,
): RelativeTimeParts | null => {
  let timestamp: number

  if (typeof time === 'number') {
    timestamp = time
  } else if (time instanceof Date) {
    timestamp = time.getTime()
  } else {
    try {
      timestamp = new Date(time).getTime()
    } catch (_error) {
      return null
    }
  }

  if (!Number.isFinite(timestamp)) {
    return null
  }

  const nowMs = now === undefined ? Date.now() : now instanceof Date ? now.getTime() : now
  if (!Number.isFinite(nowMs)) {
    return null
  }

  const diff = Math.max(0, nowMs - timestamp)

  if (diff < MINUTE) {
    return { unit: 'justNow', count: 0 }
  } else if (diff < HOUR) {
    return { unit: 'minute', count: Math.round(diff / MINUTE) }
  } else if (diff < DAY) {
    return { unit: 'hour', count: Math.round(diff / HOUR) }
  } else if (diff < WEEK) {
    return { unit: 'day', count: Math.round(diff / DAY) }
  } else if (diff < YEAR) {
    return { unit: 'week', count: Math.round(diff / WEEK) }
  } else {
    return { unit: 'year', count: Math.round(diff / YEAR) }
  }
}

/**
 * Formats the elapsed time since a given timestamp as a human-readable
 * relative string (e.g. `"3 hours ago"` or `"3h ago"` when abbreviated).
 * Returns `''` (or `options.invalidFallback`) for unparseable or non-finite inputs.
 * Pass `options.t` for localized output.
 *
 * @param time - The timestamp as a Unix ms number, ISO date string, or `Date` object.
 * @param optionsOrAbbreviate - Either a boolean (`true` for short suffixes like `5m ago`) or {@link TimeAgoOptions}.
 * @returns A relative time string like `"just now"`, `"5 minutes ago"`, or `"2d ago"`, or `invalidFallback` for invalid dates.
 */
export const timeAgo = (
  time: number | string | Date,
  optionsOrAbbreviate: boolean | TimeAgoOptions = false,
): string => {
  const options: TimeAgoOptions =
    typeof optionsOrAbbreviate === 'boolean'
      ? { abbreviate: optionsOrAbbreviate }
      : optionsOrAbbreviate
  const abbreviate = options.abbreviate ?? false
  const invalidFallback = options.invalidFallback ?? ''

  const parts = getRelativeTimeParts(time, options.now)
  if (!parts) return invalidFallback

  if (options.t) {
    return options.t(parts.unit, parts.count, { abbreviate })
  }

  const { unit, count } = parts
  if (unit === 'justNow') return 'just now'
  if (unit === 'minute') {
    return `${count}${abbreviate ? 'm' : ` minute${count === 1 ? '' : 's'}`} ago`
  }
  if (unit === 'hour') {
    return `${count}${abbreviate ? 'h' : ` hour${count === 1 ? '' : 's'}`} ago`
  }
  if (unit === 'day') {
    return `${count}${abbreviate ? 'd' : ` day${count === 1 ? '' : 's'}`} ago`
  }
  if (unit === 'week') {
    return `${count}${abbreviate ? 'w' : ` week${count === 1 ? '' : 's'}`} ago`
  }
  return `${count}${abbreviate ? 'y' : ` year${count === 1 ? '' : 's'}`} ago`
}
