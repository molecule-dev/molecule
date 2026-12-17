/**
 * RFC 5545 text escaping (§3.3.11), parameter values (§3.2, RFC 6868) and
 * the control-character checks that keep untrusted input from forging
 * content lines.
 *
 * @module
 */

import { invalidInput } from './errors.js'

/**
 * Whether a UTF-16 code unit is a line break some iCalendar reader may split
 * on: CR, LF, NEL, LINE SEPARATOR, PARAGRAPH SEPARATOR.
 *
 * @param code - A UTF-16 code unit.
 * @returns `true` for a line-breaking character.
 */
const isLineBreak = (code: number): boolean =>
  code === 0x0a || code === 0x0d || code === 0x85 || code === 0x2028 || code === 0x2029

/**
 * Whether a UTF-16 code unit is an RFC 5545 CONTROL character (`%x00-08`,
 * `%x0A-1F`, `%x7F`) — horizontal tab excluded.
 *
 * @param code - A UTF-16 code unit.
 * @returns `true` for a control character other than tab.
 */
const isControl = (code: number): boolean => (code < 0x20 && code !== 0x09) || code === 0x7f

/**
 * Escapes a TEXT value: backslash, semicolon and comma get a backslash, and
 * every line break (CRLF, CR, LF, NEL, U+2028, U+2029) becomes the two
 * characters `\n`. Other control characters are dropped, so the result can
 * never contain a raw line break.
 *
 * @param value - The raw text.
 * @returns The escaped TEXT value.
 */
export const escapeText = (value: string): string => {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    const code = value.charCodeAt(i)
    if (ch === '\\') out += '\\\\'
    else if (ch === ';') out += '\\;'
    else if (ch === ',') out += '\\,'
    else if (code === 0x0d) {
      out += '\\n'
      if (value.charCodeAt(i + 1) === 0x0a) i++
    } else if (isLineBreak(code)) out += '\\n'
    else if (!isControl(code)) out += ch
  }
  return out
}

/**
 * Reverses {@link escapeText}. `\N` is read as a newline too, and an unknown
 * escape (`\:` from some generators) yields the escaped character.
 *
 * @param value - An escaped TEXT value.
 * @returns The raw text.
 */
export const unescapeText = (value: string): string => {
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    if (ch !== '\\' || i === value.length - 1) {
      out += ch
      continue
    }
    const next = value[++i]!
    out += next === 'n' || next === 'N' ? '\n' : next
  }
  return out
}

/**
 * Splits a multi-valued TEXT property (`CATEGORIES:a,b\,c`) on its unescaped
 * commas and unescapes each value.
 *
 * @param value - The escaped property value.
 * @returns The raw values, empty ones dropped.
 */
export const splitTextList = (value: string): string[] => {
  const parts: string[] = []
  let start = 0
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\\') i++
    else if (value[i] === ',') {
      parts.push(value.slice(start, i))
      start = i + 1
    }
  }
  parts.push(value.slice(start))
  return parts.map(unescapeText).filter((part) => part.length > 0)
}

/**
 * Encodes a free-text parameter value (a `CN` display name) as a quoted
 * string. Line breaks and control characters collapse to one space (a
 * parameter can never start a new line), then RFC 6868 caret encoding writes
 * `^` as `^^` and `"` as `^'`, so the value cannot close its own quotes.
 *
 * @param value - The raw parameter text.
 * @returns The quoted, encoded parameter value.
 */
export const quoteParamValue = (value: string): string => {
  let out = ''
  let pendingSpace = false
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!
    const code = value.charCodeAt(i)
    if (isLineBreak(code) || isControl(code)) {
      pendingSpace = out.length > 0
      continue
    }
    if (pendingSpace) {
      if (ch !== ' ') out += ' '
      pendingSpace = false
    }
    if (ch === '^') out += '^^'
    else if (ch === '"') out += "^'"
    else out += ch
  }
  return `"${out.trimEnd()}"`
}

/**
 * Decodes a parameter value read from a content line: drops surrounding
 * quotes and reverses RFC 6868 caret encoding (`^n`, `^^`, `^'`).
 *
 * @param raw - The parameter value as written.
 * @returns The decoded value.
 */
export const decodeParamValue = (raw: string): string => {
  const unquoted =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw
  if (!unquoted.includes('^')) return unquoted
  let out = ''
  for (let i = 0; i < unquoted.length; i++) {
    const ch = unquoted[i]!
    const next = unquoted[i + 1]
    if (ch === '^' && next === 'n') out += '\n'
    else if (ch === '^' && next === '^') out += '^'
    else if (ch === '^' && next === "'") out += '"'
    else {
      out += ch
      continue
    }
    i++
  }
  return out
}

/**
 * Whether a value may be written as an unquoted parameter value (RFC 5545
 * `paramtext`): no control characters, no `"`, `;`, `:` or `,`.
 *
 * @param value - The candidate value.
 * @returns `true` when it is safe unquoted.
 */
export const isParamText = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i)
    if (code < 0x20 || code === 0x7f || isLineBreak(code)) return false
    const ch = value[i]
    if (ch === '"' || ch === ';' || ch === ':' || ch === ',') return false
  }
  return true
}

/**
 * Whether a UTF-16 code unit may never appear in a value written without
 * escaping: any C0 control (tab included), DEL, or a line break.
 *
 * @param code - A UTF-16 code unit.
 * @returns `true` when the character is refused.
 */
const isUnsafeVerbatim = (code: number): boolean =>
  code < 0x20 || code === 0x7f || isLineBreak(code)

/**
 * Whether a value contains a control character or line break.
 *
 * @param value - The value to check.
 * @returns `true` when it contains one.
 */
const hasControlChars = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    if (isUnsafeVerbatim(value.charCodeAt(i))) return true
  }
  return false
}

/**
 * Throws when a value that is written without escaping (uid, email, url,
 * rrule, time zone) contains a control character or line break — the only
 * way such a value could forge another property.
 *
 * @param value - The value to check.
 * @param field - Input path for the error message.
 * @throws {ICalendarError} When the value contains a control character.
 */
export const assertNoControlChars = (value: string, field: string): void => {
  if (hasControlChars(value)) {
    throw invalidInput(
      field,
      'contains a line break or control character, which could inject iCalendar properties. ' +
        'Remove it before passing the value.',
    )
  }
}

/**
 * Removes every control character and line break (tab included), so a value
 * read from a file can be written back verbatim.
 *
 * @param value - The value.
 * @returns The value without them.
 */
export const stripControlChars = (value: string): string => {
  if (!hasControlChars(value)) return value
  let out = ''
  for (let i = 0; i < value.length; i++) {
    if (!isUnsafeVerbatim(value.charCodeAt(i))) out += value[i]
  }
  return out
}

/** A plain email address as it may follow `mailto:` — no spaces, quotes or angle brackets. */
const EMAIL_ADDRESS = /^[^\s@<>"]+@[^\s@<>"]+$/

/**
 * Whether a value is an email address the bond writes as a `mailto:` URI.
 * `generate()` refuses any other address, and `parse()` skips it.
 *
 * @param value - The address, without `mailto:`.
 * @returns `true` when it is writable.
 */
export const isEmailAddress = (value: string): boolean =>
  !hasControlChars(value) && EMAIL_ADDRESS.test(value)

/**
 * Whether a value is an absolute URL the bond writes as a `URL` property.
 * `generate()` refuses any other value, and `parse()` skips it.
 *
 * @param value - The URL.
 * @returns `true` when it is writable.
 */
export const isAbsoluteUrl = (value: string): boolean =>
  !hasControlChars(value) && !/\s/.test(value) && URL.canParse(value)
