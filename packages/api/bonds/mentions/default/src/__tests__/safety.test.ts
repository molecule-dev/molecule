/**
 * Hostile-input safety.
 *
 * - Linear time: each case is 1 MB of text built to sit at a pattern's edge
 *   (endless handles, unterminated structured mentions, backtick and fence
 *   runs). A quadratic scan would need minutes on any of them; the budget
 *   leaves a loaded CI machine plenty of headroom while still failing on
 *   super-linear behaviour.
 * - Invariants: seeded random texts over the characters the parser cares
 *   about must always give ordered, non-overlapping matches whose offsets
 *   slice back to `raw`, and HTML output that holds no markup but the
 *   renderer's own.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { MentionMatch } from '@molecule/api-mentions'

import { findCodeRanges } from '../code-ranges.js'
import { extractHandles, MAX_HANDLE_LENGTH, normalizeHandle, parse } from '../parse.js'
import { render } from '../render.js'

/** Characters per adversarial input. */
const SIZE = 1_000_000

/** Generous wall-clock budget per 1 MB scan, in milliseconds. */
const BUDGET_MS = 3_000

/**
 * Repeats `unit` to roughly {@link SIZE} characters.
 *
 * @param unit - The repeating unit.
 * @returns The adversarial string.
 */
const fill = (unit: string): string => unit.repeat(Math.ceil(SIZE / unit.length))

/**
 * Backtick runs of every length 1, 2, 3, … separated by spaces — each one an
 * opener with no closer of its length.
 *
 * @returns The adversarial string.
 */
const growingBacktickRuns = (): string => {
  const parts: string[] = []
  let size = 0
  for (let length = 1; size < SIZE; length++) {
    parts.push('`'.repeat(length))
    size += length + 3
  }
  return parts.join(' @a')
}

const ADVERSARIAL: ReadonlyArray<[string, string]> = [
  ['at-sign run', fill('@')],
  ['spaced at-signs', fill('@ ')],
  ['emails', fill('a@b ')],
  ['endless handle', `@${fill('a')}`],
  ['endless dotted handle', `@${fill('a.')}`],
  ['doubled separators', `@${fill('a.-')}`],
  ['handles one over the limit', fill(` @${'a'.repeat(MAX_HANDLE_LENGTH + 1)}`)],
  ['handles at the limit', fill(` @${'a'.repeat(MAX_HANDLE_LENGTH)}`)],
  ['endless combining marks', `@a${fill('́')}`],
  ['astral letters before @', fill(`${String.fromCodePoint(0x1d49c)}@`)],
  ['structured opens', fill('@[')],
  ['unterminated display names', fill(`@[${'a'.repeat(99)}`)],
  ['over-long display names', fill(`@[${'a'.repeat(200)}](u)`)],
  ['unterminated ids', fill(`@[a](${'i'.repeat(127)}`)],
  ['over-long ids', fill(`@[a](${'i'.repeat(200)})`)],
  ['nested structured opens', fill('@[a @[b')],
  ['structured then email', fill('@[a](b)c@d ')],
  ['backtick run', fill('`')],
  ['alternating backticks', fill('`@a')],
  ['growing backtick runs', growingBacktickRuns()],
  ['unmatched backtick then mentions', `\`${fill(' @a')}`],
  ['escaped backticks', fill('\\\\\\`@a')],
  ['fence lines', fill('```\n')],
  ['tilde fences around mentions', fill('~~~~\n@a\n')],
  ['unclosed fence', `\`\`\`\n${fill('@a ')}`],
  ['blank lines', fill('\n\n')],
  ['markup', fill(`<&"'> @a `)],
]

describe('linear time on hostile input', () => {
  it.each(ADVERSARIAL)(
    '%s: parse, extractHandles and render stay within budget',
    // Each case runs four full 1 MB passes (parse, extractHandles, HTML render, markdown render),
    // each budgeted at BUDGET_MS (3 s), so the enclosing test limit needs > 4 × BUDGET_MS headroom.
    { timeout: 15_000 },
    (_name, text) => {
      for (const run of [
        (): unknown => parse(text),
        (): unknown => extractHandles(text),
        (): unknown => render(text, { urlTemplate: (m) => `/u/${encodeURIComponent(m.handle)}` }),
        (): unknown => render(text, { format: 'markdown', urlTemplate: () => '/u' }),
      ]) {
        const started = performance.now()
        run()
        expect(performance.now() - started).toBeLessThan(BUDGET_MS)
      }
    },
  )

  /**
   * A flat budget misses a mildly quadratic scan (an unbounded `indexOf` per
   * paragraph took 0.4 s per megabyte), so also check growth: 4× the input
   * must cost well under the 16× a quadratic scan pays. The best of three
   * runs, plus a small constant, absorbs GC pauses and timer noise.
   */
  it.each<[string, (size: number) => string]>([
    ['many short fenced blocks', (size) => '~~~~\n@a\n'.repeat(size / 8)],
    ['many paragraphs', (size) => '@a b\n\n'.repeat(size / 6)],
    ['many code spans', (size) => '`x` @a '.repeat(size / 8)],
    ['many structured mentions', (size) => '@[A b](u_1) '.repeat(size / 12)],
    ['many emails and handles', (size) => 'a@b.c @d '.repeat(size / 9)],
  ])(
    '%s: time grows linearly with the input',
    // Best-of-3 across 250 KB and 1 MB inputs runs six parse+render passes per case.
    { timeout: 15_000 },
    (_name, build) => {
      const best = (text: string): number => {
        let fastest = Infinity
        for (let i = 0; i < 3; i++) {
          const started = performance.now()
          parse(text)
          render(text, { urlTemplate: () => '/u' })
          fastest = Math.min(fastest, performance.now() - started)
        }
        return fastest
      }
      const small = best(build(250_000))
      const large = best(build(1_000_000))
      expect(large).toBeLessThan(small * 8 + 25)
    },
  )

  it('finds every mention in a megabyte of them', () => {
    const text = fill(' @a')
    expect(parse(text)).toHaveLength(text.length / 3)
    expect(extractHandles(text)).toEqual(['a'])
  })
})

/**
 * A small seeded PRNG (mulberry32), so failures reproduce.
 *
 * @param seed - The seed.
 * @returns A function returning floats in [0, 1).
 */
const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ALPHABET = [
  '@',
  '@',
  '@',
  'a',
  'B',
  'z',
  '1',
  '_',
  '.',
  '-',
  ' ',
  ' ',
  '\n',
  '`',
  '`',
  '~',
  '[',
  ']',
  '(',
  ')',
  ':',
  '/',
  '\\',
  '<',
  '>',
  '&',
  '"',
  "'",
  '*',
  'é',
  '́',
  String.fromCodePoint(0x1d49c),
  'javascript:',
  '```',
  '@[Jo](u_1)',
  '\n\n',
]

const randomText = (random: () => number): string => {
  const length = Math.floor(random() * 60)
  let text = ''
  for (let i = 0; i < length; i++) text += ALPHABET[Math.floor(random() * ALPHABET.length)]
  return text
}

const expectWellFormed = (text: string, matches: MentionMatch[]): void => {
  let last = 0
  for (const match of matches) {
    expect(match.start).toBeGreaterThanOrEqual(last)
    expect(match.end).toBeGreaterThan(match.start)
    expect(text.slice(match.start, match.end)).toBe(match.raw)
    expect(match.raw.startsWith('@')).toBe(true)
    if (match.id === undefined) {
      expect(match.raw).toBe(`@${match.handle}`)
      expect([...match.handle].length).toBeLessThanOrEqual(MAX_HANDLE_LENGTH)
    } else {
      expect(match.handle).toBe(match.id)
      expect(match.displayName?.trim()).toBe(match.displayName)
    }
    last = match.end
  }
}

/** The renderer's own HTML: a mention span or link, with escaped values. */
const OWN_MARKUP =
  /<(a|span) class="mention"(?: href="[^"<>]*")? data-mention-(?:handle|id)="[^"<>]*">[^<>"]*<\/\1>/g

describe('invariants on random text', () => {
  const random = mulberry32(0x6d656e74)
  const texts = Array.from({ length: 3000 }, () => randomText(random))

  it('parse gives ordered, non-overlapping matches that slice back to raw', () => {
    for (const text of texts) {
      expectWellFormed(text, parse(text))
      expectWellFormed(text, parse(text, { ignoreCodeBlocks: false }))
    }
  })

  it('code-skipping only removes matches, never adds or changes them', () => {
    for (const text of texts) {
      const all = parse(text, { ignoreCodeBlocks: false }).map((m) => `${m.start}:${m.raw}`)
      const code = findCodeRanges(text)
      for (const match of parse(text)) {
        expect(code.some((range) => range.start <= match.start && match.start < range.end)).toBe(
          false,
        )
        // A plain mention is the same with or without code skipping.
        if (match.id === undefined) expect(all).toContain(`${match.start}:${match.raw}`)
      }
    }
  })

  it('code ranges are sorted, non-overlapping and inside the text', () => {
    for (const text of texts) {
      let last = 0
      for (const range of findCodeRanges(text)) {
        expect(range.start).toBeGreaterThanOrEqual(last)
        expect(range.end).toBeGreaterThan(range.start)
        expect(range.end).toBeLessThanOrEqual(text.length)
        last = range.end
      }
    }
  })

  it('extractHandles is the distinct normalized handles of parse', () => {
    for (const text of texts) {
      const expected = [...new Set(parse(text).map((m) => normalizeHandle(m.handle)))]
      expect(extractHandles(text)).toEqual(expected)
    }
  })

  it("html output contains no markup but the renderer's own", () => {
    for (const text of texts) {
      for (const urlTemplate of [
        undefined,
        (m: MentionMatch): string => m.raw,
        (m: MentionMatch): string => m.id ?? m.handle,
        (m: MentionMatch): string => `/u/${m.displayName ?? m.handle}"><script>`,
      ]) {
        const html = render(text, { urlTemplate })
        const rest = html.replace(OWN_MARKUP, '')
        expect(rest, JSON.stringify(text)).not.toMatch(/[<>"']/)
        // No template here returns an http(s) URL, so no href may carry a scheme.
        for (const [, href] of html.matchAll(/href="([^"]*)"/g)) {
          expect(href, JSON.stringify(text)).not.toMatch(/^[^/?#]*:/)
        }
      }
    }
  })

  it('plain output differs from the input only where structured mentions were', () => {
    for (const text of texts) {
      if (!parse(text).some((m) => m.id !== undefined)) {
        expect(render(text, { format: 'plain' })).toBe(text)
      }
    }
  })
})
