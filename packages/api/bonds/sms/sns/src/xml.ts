/**
 * Minimal, linear-time reader for Amazon SNS Query API XML responses.
 *
 * SNS answers with small, flat documents (`<PublishResponse>`,
 * `<ErrorResponse>`) whose elements carry no nested same-name children. This
 * reader walks them with `indexOf` only — no backtracking regular
 * expressions, no XML library — so a hostile or malformed body (a gateway
 * HTML page, a truncated response) costs linear time and simply yields
 * `undefined`.
 *
 * @module
 */

import type { AwsSnsErrorBody } from './types.js'

/** An element's inner-content range inside a document. */
interface XmlRange {
  /** Index of the first character after the start tag. */
  start: number
  /** Index of the end tag's `<` (equal to `start` for a self-closing element). */
  end: number
}

/** Named entities XML predefines. */
const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/**
 * Whether a character may follow an element name inside its start tag.
 *
 * @param char - The character after `<Name`.
 * @returns `true` for `>`, `/` or XML whitespace.
 */
const endsTagName = (char: string): boolean =>
  char === '>' || char === '/' || char === ' ' || char === '\t' || char === '\n' || char === '\r'

/**
 * Finds the first `<tag>` element within `[from, to)` and returns its inner range.
 *
 * @param xml - The document.
 * @param tag - The element name (no namespace prefix).
 * @param from - Where the search starts.
 * @param to - Where the search ends (exclusive).
 * @returns The inner range, or `undefined` when the element is absent or unclosed.
 */
const findElement = (xml: string, tag: string, from: number, to: number): XmlRange | undefined => {
  const open = `<${tag}`
  const close = `</${tag}>`
  let cursor = from
  while (cursor < to) {
    const at = xml.indexOf(open, cursor)
    if (at === -1 || at >= to) return undefined
    const afterName = at + open.length
    if (!endsTagName(xml.charAt(afterName))) {
      // A longer name sharing this prefix (`<MessageIdX>`): keep scanning.
      cursor = afterName
      continue
    }
    const startTagEnd = xml.indexOf('>', afterName)
    if (startTagEnd === -1 || startTagEnd >= to) return undefined
    if (xml.charAt(startTagEnd - 1) === '/') {
      return { start: startTagEnd + 1, end: startTagEnd + 1 }
    }
    const end = xml.indexOf(close, startTagEnd + 1)
    if (end === -1 || end + close.length > to) return undefined
    return { start: startTagEnd + 1, end }
  }
  return undefined
}

/**
 * Decodes the five predefined XML entities and numeric character references.
 * Unknown or out-of-range references are kept verbatim.
 *
 * @param text - Raw element text.
 * @returns The decoded text.
 */
export function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(
    /&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));/g,
    (entity: string, decimal?: string, hex?: string, name?: string) => {
      if (name) return NAMED_ENTITIES[name] ?? entity
      const codePoint = decimal ? Number.parseInt(decimal, 10) : Number.parseInt(hex ?? '', 16)
      return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity
    },
  )
}

/**
 * Reads the text of the element at `path`, each name searched inside the
 * previous element (the first name anywhere in the document).
 *
 * @param xml - The document.
 * @param path - Element names from outermost to innermost.
 * @returns The trimmed, entity-decoded text, or `undefined` when the element is absent or empty.
 */
export function readXmlText(xml: string, path: readonly string[]): string | undefined {
  let range: XmlRange = { start: 0, end: xml.length }
  for (const tag of path) {
    const found = findElement(xml, tag, range.start, range.end)
    if (!found) return undefined
    range = found
  }
  const text = decodeXmlEntities(xml.slice(range.start, range.end).trim())
  return text || undefined
}

/**
 * Reads the `MessageId` of an SNS `<PublishResponse>`.
 *
 * @param xml - The response body.
 * @returns The message id, or `undefined` when the body is not a publish response.
 */
export function parsePublishMessageId(xml: string): string | undefined {
  return readXmlText(xml, ['PublishResponse', 'PublishResult', 'MessageId'])
}

/**
 * Reads an SNS `<ErrorResponse>` (or any body carrying an `<Error>` element).
 *
 * @param xml - The response body.
 * @returns The error fields, or `undefined` when the body has no `<Error>` with a code or message.
 */
export function parseErrorResponse(xml: string): AwsSnsErrorBody | undefined {
  const code = readXmlText(xml, ['Error', 'Code'])
  const message = readXmlText(xml, ['Error', 'Message'])
  if (!code && !message) return undefined
  const body: AwsSnsErrorBody = {}
  const type = readXmlText(xml, ['Error', 'Type'])
  const requestId = readXmlText(xml, ['RequestId'])
  if (type) body.type = type
  if (code) body.code = code
  if (message) body.message = message
  if (requestId) body.requestId = requestId
  return body
}
