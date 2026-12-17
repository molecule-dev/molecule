/**
 * RFC 5545 §3.1 content-line folding and unfolding.
 *
 * @module
 */

/** Longest physical line, in UTF-8 octets, excluding the CRLF. */
export const MAX_LINE_OCTETS = 75

/** The content-line delimiter. */
export const CRLF = '\r\n'

/**
 * UTF-8 length of one code point.
 *
 * @param codePoint - A Unicode code point (lone surrogates encode as U+FFFD).
 * @returns 1–4.
 */
const utf8Length = (codePoint: number): number => {
  if (codePoint < 0x80) return 1
  if (codePoint < 0x800) return 2
  if (codePoint < 0x10000) return 3
  return 4
}

/**
 * Folds one content line so that no physical line exceeds 75 UTF-8 octets:
 * a CRLF plus one space is inserted before the code point that would cross
 * the limit (the space counts toward the continuation line). A multi-byte
 * UTF-8 character is never split.
 *
 * @param line - One unfolded content line, without its CRLF.
 * @returns The folded line, without a trailing CRLF.
 */
export const foldLine = (line: string): string => {
  let out = ''
  let octets = 0
  for (const ch of line) {
    const size = utf8Length(ch.codePointAt(0)!)
    if (octets + size > MAX_LINE_OCTETS) {
      out += `${CRLF} `
      octets = 1
    }
    out += ch
    octets += size
  }
  return out
}

/**
 * Splits iCalendar text into unfolded content lines. Accepts CRLF, LF or CR
 * delimiters, joins every line that starts with a space or tab onto the
 * previous one (dropping that one whitespace character), strips a leading
 * byte-order mark, and drops empty lines.
 *
 * @param text - Raw iCalendar text.
 * @returns The logical content lines.
 */
export const unfoldLines = (text: string): string[] => {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines: string[] = []
  for (const physical of source.split(/\r\n|\n|\r/)) {
    const first = physical[0]
    if ((first === ' ' || first === '\t') && lines.length > 0) {
      lines[lines.length - 1] += physical.slice(1)
    } else if (physical.length > 0) {
      lines.push(physical)
    }
  }
  return lines
}
