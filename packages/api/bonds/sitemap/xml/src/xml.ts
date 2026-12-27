/**
 * XML string builder utilities.
 *
 * Zero-dependency XML generation for sitemaps, RSS, and Atom feeds.
 *
 * @module
 */

/**
 * Escapes special XML characters in a string.
 *
 * @param str - The string to escape.
 * @returns The XML-safe string.
 */
export const escapeXml = (str: string): string =>
  str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')

/**
 * Wraps content in an XML element. If content is `undefined` or empty, returns empty string.
 *
 * @param tag - The element tag name.
 * @param content - The element text content.
 * @param attributes - Optional element attributes.
 * @returns The XML element string, or empty string if no content.
 */
export const xmlElement = (
  tag: string,
  content?: string,
  attributes?: Record<string, string>,
): string => {
  if (content === undefined || content === '') {
    return ''
  }

  const attrs = attributes
    ? ' ' +
      Object.entries(attributes)
        .map(([k, v]) => `${k}="${escapeXml(v)}"`)
        .join(' ')
    : ''

  return `<${tag}${attrs}>${escapeXml(content)}</${tag}>`
}

/**
 * Creates a self-closing XML element with attributes.
 *
 * @param tag - The element tag name.
 * @param attributes - Element attributes.
 * @returns The self-closing XML element string.
 */
export const xmlSelfClosing = (tag: string, attributes: Record<string, string>): string => {
  const attrs = Object.entries(attributes)
    .map(([k, v]) => `${k}="${escapeXml(v)}"`)
    .join(' ')
  return `<${tag} ${attrs}/>`
}

/**
 * Formats a Date or ISO string to an ISO 8601 date string (W3C format).
 *
 * @param date - A Date object or ISO 8601 string.
 * @returns An ISO 8601 date string.
 */
export const toISODate = (date: string | Date): string => {
  if (date instanceof Date) {
    return date.toISOString()
  }
  return date
}

/**
 * Matches a datetime string that includes a time component (`T00:00` or `00:00`)
 * along with an explicit timezone indicator (`Z`, `±HH:MM`, `±HHMM`, `GMT`, `UTC`,
 * or standard RFC 822 timezone abbreviations).
 */
const TIME_COMPONENT_RE = /(?:T|\s)\d{1,2}:\d{2}/i
const EXPLICIT_TIMEZONE_RE =
  /(?:Z|[+-]\d{2}:?\d{2}|\b(?:GMT|UTC|UT|EST|EDT|CST|CDT|MST|MDT|PST|PDT)\b)\s*$/i

/**
 * Formats a Date or ISO/RFC 822 string to an RFC 822 date string (for RSS).
 *
 * Rejects invalid `Date` values, unparseable strings, and datetime strings that
 * specify a time without an explicit timezone (which would otherwise depend on
 * the host machine's local timezone). Date-only strings (`YYYY-MM-DD`) are
 * interpreted as UTC midnight per ECMAScript and accepted.
 *
 * @param date - A valid `Date` object or date/datetime string with explicit timezone.
 * @returns An RFC 822 date string.
 * @throws {RangeError} When `date` is invalid or omits a timezone on a datetime string.
 */
export const toRFC822 = (date: string | Date): string => {
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) {
      throw new RangeError('Invalid RSS date: Date instance is NaN')
    }
    return date.toUTCString()
  }
  const trimmed = String(date).trim()
  if (!trimmed) {
    throw new RangeError('Invalid RSS date: empty date string')
  }
  if (TIME_COMPONENT_RE.test(trimmed) && !EXPLICIT_TIMEZONE_RE.test(trimmed)) {
    throw new RangeError(
      `Ambiguous RSS datetime "${trimmed}": include an explicit timezone (e.g. Z, +00:00, or GMT)`,
    )
  }
  const parsed = new Date(trimmed)
  if (Number.isNaN(parsed.getTime())) {
    throw new RangeError(`Invalid RSS date: "${trimmed}"`)
  }
  return parsed.toUTCString()
}

/**
 * Joins non-empty lines, optionally with indentation.
 *
 * @param lines - Array of XML line strings (empty strings are filtered out).
 * @param indent - Indentation string per level.
 * @param level - Current indentation level.
 * @returns Joined string.
 */
export const joinLines = (lines: string[], indent: string, level: number): string => {
  const prefix = indent.repeat(level)
  return lines
    .filter((line) => line !== '')
    .map((line) => `${prefix}${line}`)
    .join('\n')
}
