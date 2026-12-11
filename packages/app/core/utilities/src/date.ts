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

/** Options for {@link timeAgo}. */
export interface TimeAgoOptions {
  /** Use short suffixes (`m`, `h`, `d`, `w`, `y`) instead of full words. Defaults to `false`. */
  abbreviate?: boolean
  /** Reference "now" timestamp (Unix ms or `Date`). Defaults to `Date.now()`. */
  now?: number | Date
  /** String returned when `time` cannot be parsed into a finite date. Defaults to `''`. */
  invalidFallback?: string
}

/**
 * Formats the elapsed time since a given timestamp as a human-readable
 * relative string (e.g. `"3 hours ago"` or `"3h ago"` when abbreviated).
 * Returns `''` (or `options.invalidFallback`) for unparseable or non-finite inputs.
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

  let timestamp: number

  if (typeof time === 'number') {
    timestamp = time
  } else if (time instanceof Date) {
    timestamp = time.getTime()
  } else {
    try {
      timestamp = new Date(time).getTime()
    } catch (_error) {
      // new Date() throws only for certain invalid inputs in some environments;
      // falling back to invalidFallback is the safe no-op here.
      return invalidFallback
    }
  }

  if (!Number.isFinite(timestamp)) {
    return invalidFallback
  }

  const nowMs =
    options.now === undefined
      ? Date.now()
      : options.now instanceof Date
        ? options.now.getTime()
        : options.now

  if (!Number.isFinite(nowMs)) {
    return invalidFallback
  }

  const diff = Math.max(0, nowMs - timestamp)

  if (diff < MINUTE) {
    return 'just now'
  } else if (diff < HOUR) {
    const count = Math.round(diff / MINUTE)
    return `${count}${abbreviate ? 'm' : ` minute${count === 1 ? '' : 's'}`} ago`
  } else if (diff < DAY) {
    const count = Math.round(diff / HOUR)
    return `${count}${abbreviate ? 'h' : ` hour${count === 1 ? '' : 's'}`} ago`
  } else if (diff < WEEK) {
    const count = Math.round(diff / DAY)
    return `${count}${abbreviate ? 'd' : ` day${count === 1 ? '' : 's'}`} ago`
  } else if (diff < YEAR) {
    const count = Math.round(diff / WEEK)
    return `${count}${abbreviate ? 'w' : ` week${count === 1 ? '' : 's'}`} ago`
  } else {
    const count = Math.round(diff / YEAR)
    return `${count}${abbreviate ? 'y' : ` year${count === 1 ? '' : 's'}`} ago`
  }
}
