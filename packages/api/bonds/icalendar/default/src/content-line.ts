/**
 * Reading and writing single RFC 5545 content lines
 * (`name *(";" param) ":" value`).
 *
 * @module
 */

import { foldLine } from './fold.js'
import { decodeParamValue } from './text.js'

/**
 * One parsed content line. Names (property and parameter) are upper-cased;
 * parameter values are unquoted and RFC 6868-decoded; the value is raw.
 */
export interface ContentLine {
  /** Property name, upper-cased (`DTSTART`). */
  name: string
  /** Parameters by upper-cased name; each may carry several values. */
  params: Record<string, string[]>
  /** The raw property value (still TEXT-escaped where applicable). */
  value: string
}

/**
 * Parses one unfolded content line. Quoted parameter values may contain
 * `;`, `:` and `,`.
 *
 * @param line - One unfolded content line.
 * @returns The parsed line, or `undefined` when it is malformed (no `:`,
 *   empty name, unterminated quote).
 */
export const parseContentLine = (line: string): ContentLine | undefined => {
  let i = 0
  while (i < line.length && line[i] !== ';' && line[i] !== ':') i++
  const name = line.slice(0, i).trim().toUpperCase()
  if (!name || i >= line.length) return undefined

  const params: Record<string, string[]> = {}
  while (line[i] === ';') {
    i++
    const nameStart = i
    while (i < line.length && line[i] !== '=' && line[i] !== ';' && line[i] !== ':') i++
    const paramName = line.slice(nameStart, i).trim().toUpperCase()
    const values: string[] = []
    if (line[i] === '=') {
      do {
        i++
        if (line[i] === '"') {
          const close = line.indexOf('"', i + 1)
          if (close < 0) return undefined
          values.push(decodeParamValue(line.slice(i, close + 1)))
          i = close + 1
        } else {
          const valueStart = i
          while (i < line.length && line[i] !== ',' && line[i] !== ';' && line[i] !== ':') i++
          values.push(decodeParamValue(line.slice(valueStart, i)))
        }
      } while (line[i] === ',')
    }
    if (paramName) params[paramName] = [...(params[paramName] ?? []), ...values]
  }
  if (line[i] !== ':') return undefined
  return { name, params, value: line.slice(i + 1) }
}

/**
 * Writes one folded content line. Parameter values must already be safe:
 * quoted with `quoteParamValue()` or checked with `isParamText()`.
 *
 * @param name - Property name.
 * @param value - Property value, already escaped for its value type.
 * @param params - Parameter name/value pairs, in output order.
 * @returns The folded line, without a trailing CRLF.
 */
export const formatContentLine = (
  name: string,
  value: string,
  params: ReadonlyArray<readonly [string, string]> = [],
): string => {
  let head = name
  for (const [paramName, paramValue] of params) head += `;${paramName}=${paramValue}`
  return foldLine(`${head}:${value}`)
}
