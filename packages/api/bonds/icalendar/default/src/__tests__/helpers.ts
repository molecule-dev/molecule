/**
 * Shared test helpers.
 *
 * @module
 */

import { readFileSync } from 'node:fs'

import { createProvider } from '../provider.js'

/** A fixed `DTSTAMP` clock. */
export const NOW = new Date('2026-04-01T00:00:00Z')

/** A provider with a fixed clock. */
export const fixedProvider = createProvider({ now: () => NOW })

/**
 * Reads a fixture with CRLF line endings (as served), or LF.
 *
 * @param name - Fixture file name.
 * @param lineEnding - `'crlf'` (default) or `'lf'`.
 * @returns The fixture text.
 */
export const loadFixture = (name: string, lineEnding: 'crlf' | 'lf' = 'crlf'): string => {
  const text = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').replace(
    /\r\n/g,
    '\n',
  )
  return lineEnding === 'crlf' ? text.replace(/\n/g, '\r\n') : text
}

/**
 * Splits generated output into physical lines, asserting the CRLF framing.
 *
 * @param ics - Generated text.
 * @returns Physical lines without their CRLF.
 */
export const physicalLines = (ics: string): string[] => {
  if (!ics.endsWith('\r\n')) throw new Error('output must end with CRLF')
  const lines = ics.slice(0, -2).split('\r\n')
  for (const line of lines) {
    if (line.includes('\r') || line.includes('\n'))
      throw new Error(`bare CR or LF in ${JSON.stringify(line)}`)
  }
  return lines
}

/**
 * Unfolds generated output into logical content lines.
 *
 * @param ics - Generated text.
 * @returns Logical lines.
 */
export const logicalLines = (ics: string): string[] => {
  const out: string[] = []
  for (const line of physicalLines(ics)) {
    if (line.startsWith(' ')) out[out.length - 1] += line.slice(1)
    else out.push(line)
  }
  return out
}

/**
 * The logical lines of the first component with a name.
 *
 * @param ics - Generated text.
 * @param name - Component name (`VEVENT`).
 * @param index - Which occurrence.
 * @returns Its lines, BEGIN/END included.
 */
export const componentLines = (ics: string, name: string, index = 0): string[] => {
  const lines = logicalLines(ics)
  let seen = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === `BEGIN:${name}` && ++seen === index) {
      const end = lines.indexOf(`END:${name}`, i)
      return lines.slice(i, end + 1)
    }
  }
  throw new Error(`no ${name} #${index}`)
}
