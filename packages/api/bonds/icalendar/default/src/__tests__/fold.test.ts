import { describe, expect, it } from 'vitest'

import { CRLF, foldLine, MAX_LINE_OCTETS, unfoldLines } from '../fold.js'

const octets = (text: string): number => Buffer.byteLength(text, 'utf8')

/**
 * Asserts the folding invariants for one line.
 *
 * @param line - The unfolded line.
 */
const expectValidFold = (line: string): void => {
  const folded = foldLine(line)
  const physical = folded.split(CRLF)
  physical.forEach((part, i) => {
    expect(octets(part)).toBeLessThanOrEqual(MAX_LINE_OCTETS)
    if (i > 0) expect(part.startsWith(' ')).toBe(true)
    // No character was split: no lone surrogate at either edge of a physical line.
    expect(part).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    )
  })
  // Lines are filled: every line but the last could not take its successor's first character.
  for (let i = 0; i < physical.length - 1; i++) {
    const next = [...physical[i + 1]!.slice(1)][0]!
    expect(octets(physical[i]!) + octets(next)).toBeGreaterThan(MAX_LINE_OCTETS)
  }
  expect(unfoldLines(folded)).toEqual([line])
}

describe('foldLine', () => {
  it('leaves a line of exactly 75 octets alone', () => {
    const line = `SUMMARY:${'x'.repeat(67)}`
    expect(octets(line)).toBe(75)
    expect(foldLine(line)).toBe(line)
  })

  it('folds a 76-octet line into 75 + space + 1', () => {
    const line = `SUMMARY:${'x'.repeat(68)}`
    expect(foldLine(line)).toBe(`SUMMARY:${'x'.repeat(67)}${CRLF} x`)
  })

  it('counts the continuation space toward the next 75 octets', () => {
    const folded = foldLine(`X:${'a'.repeat(300)}`)
    const [, second] = folded.split(CRLF)
    expect(octets(second!)).toBe(75)
    expect(second!.slice(1)).toBe('a'.repeat(74))
  })

  it.each([
    ['2-byte', 'é'],
    ['3-byte', '会'],
    ['4-byte', '🚀'],
  ])('never splits a %s character at any alignment', (_label, char) => {
    for (let prefix = 0; prefix < 8; prefix++) {
      expectValidFold(`DESCRIPTION:${'p'.repeat(prefix)}${char.repeat(80)}`)
    }
  })

  it('handles mixed-width text of many lengths', () => {
    const alphabet = ['a', ' ', 'é', 'ß', '会', '議', '🚀', '👩‍💻', '\\n', ',']
    let seed = 7
    for (let n = 0; n < 200; n++) {
      let text = 'DESCRIPTION:'
      const length = n * 3
      for (let i = 0; i < length; i++) {
        seed = (seed * 1103515245 + 12345) % 2147483648
        text += alphabet[seed % alphabet.length]
      }
      expectValidFold(text)
    }
  })

  it('returns an empty line unchanged', () => {
    expect(foldLine('')).toBe('')
  })
})

describe('unfoldLines', () => {
  it('joins space- and tab-folded continuations, dropping one whitespace character', () => {
    expect(unfoldLines('DESCRIPTION:ab\r\n c\r\n\t d\r\nSUMMARY:x\r\n')).toEqual([
      'DESCRIPTION:abc d',
      'SUMMARY:x',
    ])
  })

  it('accepts LF and lone CR line endings', () => {
    expect(unfoldLines('A:1\nB:2\n 3\rC:4')).toEqual(['A:1', 'B:23', 'C:4'])
  })

  it('strips a byte-order mark and drops empty lines', () => {
    expect(unfoldLines('\uFEFFBEGIN:VCALENDAR\r\n\r\n\r\nEND:VCALENDAR')).toEqual([
      'BEGIN:VCALENDAR',
      'END:VCALENDAR',
    ])
  })

  it('keeps a leading continuation line (nothing to join it to) as its own line', () => {
    expect(unfoldLines(' orphan\r\nA:1')).toEqual([' orphan', 'A:1'])
  })
})
