/**
 * Unit + round-trip tests for the zero-dependency YAML emitter. Every
 * round-trip parses with the REAL `yaml` parser in BOTH YAML 1.2 mode and
 * YAML 1.1 mode (GitLab parses `.gitlab-ci.yml` with Ruby's Psych, a 1.1
 * parser), so a string is only "safe" when it survives either dialect.
 */

import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'

import { needsQuotes, stringifyYAML } from '../yaml.js'

/** Parses with YAML 1.2 (core schema). */
const parse12 = (source: string): unknown => parse(source)
/** Parses with YAML 1.1 (GitLab/Psych dialect family). */
const parse11 = (source: string): unknown => parse(source, { version: '1.1' })

/**
 * Serializes `{ value }` and asserts both dialects read back the same value.
 *
 * @param value - The value to round-trip.
 * @returns The emitted YAML.
 */
const expectRoundTrip = (value: unknown): string => {
  const yaml = stringifyYAML([['value', value]])
  expect(parse12(yaml), `YAML 1.2 round-trip of ${JSON.stringify(value)}:\n${yaml}`).toEqual({
    value,
  })
  expect(parse11(yaml), `YAML 1.1 round-trip of ${JSON.stringify(value)}:\n${yaml}`).toEqual({
    value,
  })
  return yaml
}

const NEL = String.fromCodePoint(0x85)
const LINE_SEPARATOR = String.fromCodePoint(0x2028)
const PARAGRAPH_SEPARATOR = String.fromCodePoint(0x2029)
const BOM = String.fromCodePoint(0xfeff)
const ROCKET = String.fromCodePoint(0x1f680)

describe('needsQuotes', () => {
  it.each([
    'build',
    'npm ci --cache .npm --prefer-offline',
    '.node',
    'ubuntu-latest',
    'a-b',
    '--flag',
    'v1.2.3',
    'a,b',
    'x[1]',
    'docs/**',
    '/certs',
    'when never',
  ])('leaves %j plain', (value) => {
    expect(needsQuotes(value)).toBe(false)
  })

  it.each([
    '',
    ' leading',
    'trailing ',
    'a:b',
    'key: value',
    'a #comment',
    "it's",
    'say "hi"',
    'a\tb',
    '*',
    '* * * * *',
    '**',
    '&anchor',
    '!tag',
    '|',
    '>',
    '%directive',
    '@at',
    '`tick`',
    '$CI_COMMIT_TAG',
    '<<',
    '=',
    '~',
    '- item',
    '-',
    '?',
    '? key',
    '---',
    '...',
    '[flow]',
    '{flow}',
    ',comma',
  ])('quotes indicator/special string %j', (value) => {
    expect(needsQuotes(value)).toBe(true)
  })

  it.each(['true', 'False', 'YES', 'no', 'On', 'off', 'y', 'N', 'null', 'NULL'])(
    'quotes boolean/null word %j (YAML 1.1 and 1.2)',
    (value) => {
      expect(needsQuotes(value)).toBe(true)
    },
  )

  it.each([
    '20',
    '20.10',
    '-1',
    '+1',
    '.5',
    '1e3',
    '0x1A',
    '0o17',
    '0b101',
    '017',
    '1_000',
    '1,000',
    '12:30',
    '2026-12-17',
    '2001-12-14 21:59:43.10 -5',
    '.inf',
    '-.Inf',
    '.NaN',
    '24-slim',
  ])('quotes number-like string %j', (value) => {
    expect(needsQuotes(value)).toBe(true)
  })
})

describe('stringifyYAML — scalars', () => {
  it('writes simple strings plain and specials single-quoted', () => {
    expect(stringifyYAML([['a', 'build']])).toBe('a: build\n')
    expect(stringifyYAML([['a', 'node:24']])).toBe("a: 'node:24'\n")
    expect(stringifyYAML([['a', "it's"]])).toBe("a: 'it''s'\n")
    expect(stringifyYAML([['a', '']])).toBe("a: ''\n")
  })

  it('writes numbers, booleans and null', () => {
    expect(stringifyYAML([['num', 30]])).toBe('num: 30\n')
    expect(stringifyYAML([['num', -1.5]])).toBe('num: -1.5\n')
    // A bare `n` key is a YAML 1.1 boolean, so even keys get quoted.
    expect(stringifyYAML([['n', 30]])).toBe("'n': 30\n")
    expect(stringifyYAML([['b', false]])).toBe('b: false\n')
    expect(stringifyYAML([['z', null]])).toBe('z: null\n')
    expect(stringifyYAML([['i', Infinity]])).toBe('i: .inf\n')
    expect(stringifyYAML([['i', -Infinity]])).toBe('i: -.inf\n')
    expect(stringifyYAML([['i', NaN]])).toBe('i: .nan\n')
  })

  it('round-trips numbers, booleans, null and non-finite numbers', () => {
    for (const value of [0, 30, -1.5, 1e21, true, false, null, Infinity, -Infinity, NaN]) {
      expectRoundTrip(value)
    }
  })

  it('keeps version-like strings as strings (20.10 must not become 20.1)', () => {
    const yaml = expectRoundTrip(['18', '20.10', '22'])
    expect(yaml).toContain("- '20.10'")
  })

  it('keeps YAML 1.1 type-flipping words and forms as strings', () => {
    for (const value of [
      'on',
      'yes',
      'off',
      'y',
      'n',
      '0o17',
      '017',
      '0x1A',
      '1,000',
      '12:30',
      '2026-12-17',
    ]) {
      expectRoundTrip(value)
    }
  })
})

describe('stringifyYAML — multi-line strings', () => {
  it('uses a strip block scalar for text without a trailing newline', () => {
    expect(stringifyYAML([['run', 'line1\nline2']])).toBe('run: |-\n  line1\n  line2\n')
  })

  it('uses a clip block scalar for text ending in one newline', () => {
    expect(stringifyYAML([['run', 'line1\nline2\n']])).toBe('run: |\n  line1\n  line2\n')
    expectRoundTrip('line1\nline2\n')
  })

  it('round-trips blank lines, shell syntax and comment-like lines inside a block', () => {
    expectRoundTrip('set -e\n\ncd app # go\n- not a list\nkey: value\n  indented')
  })

  it('falls back to double quotes when a block scalar cannot represent the text', () => {
    for (const value of [
      ' leading\nindent',
      'trailing \nspace',
      'two\n\n',
      '\n',
      '\n\n',
      'tab\t\nend',
    ]) {
      const yaml = expectRoundTrip(value)
      expect(yaml).toMatch(/^value: "/)
    }
  })

  it('indents block scalars inside sequences and nested mappings correctly', () => {
    const yaml = expectRoundTrip([{ script: 'a\nb', nested: ['c\nd'] }, 'e\nf'])
    expect(yaml).toContain('  - script: |-\n      a\n      b')
  })
})

describe('stringifyYAML — escapes', () => {
  it('double-quotes control characters, CR, NEL, LS, PS and BOM', () => {
    for (const value of [
      `a${String.fromCodePoint(0)}b`,
      `bell${String.fromCodePoint(7)}`,
      'crlf\r\nline',
      `nel${NEL}x`,
      `ls${LINE_SEPARATOR}x`,
      `ps${PARAGRAPH_SEPARATOR}x`,
      `${BOM}bom`,
      `del${String.fromCodePoint(0x7f)}`,
    ]) {
      const yaml = expectRoundTrip(value)
      expect(yaml).toMatch(/^value: "/)
    }
  })

  it('escapes lone surrogates but keeps paired code points (emoji) as-is', () => {
    expectRoundTrip(String.fromCharCode(0xd800))
    expectRoundTrip(`x${String.fromCharCode(0xdc00)}`)
    const yaml = expectRoundTrip(`${ROCKET} deploy`)
    expect(yaml).toBe(`value: ${ROCKET} deploy\n`)
  })
})

describe('stringifyYAML — collections', () => {
  it('omits undefined object fields and writes undefined array items as null', () => {
    expect(stringifyYAML([['a', { x: 1, y: undefined }]])).toBe('a:\n  x: 1\n')
    expect(parse12(stringifyYAML([['a', [1, undefined]]]))).toEqual({ a: [1, null] })
  })

  it('writes empty collections inline', () => {
    expect(stringifyYAML([['a', {}]])).toBe('a: {}\n')
    expect(stringifyYAML([['a', []]])).toBe('a: []\n')
    expect(stringifyYAML([['a', { b: {}, c: [], d: { e: undefined } }]])).toBe(
      'a:\n  b: {}\n  c: []\n  d: {}\n',
    )
    expectRoundTrip({ b: {}, c: [] })
  })

  it('keeps nested mappings inside sequence items as children of the item', () => {
    const value = [{ name: 'x', with: { a: 1, b: { c: 2, d: ['e', { f: 'g' }] } } }, { name: 'y' }]
    const yaml = expectRoundTrip(value)
    expect(yaml).toContain('  - name: x\n    with:\n      a: 1\n      b:\n        c: 2')
  })

  it('writes nested sequences compactly and round-trips them', () => {
    const yaml = expectRoundTrip([
      [1, 2],
      [3, [4, 5]],
    ])
    expect(yaml).toContain('  - - 1\n    - 2')
  })

  it('quotes keys that need it', () => {
    const value = { 'test:unit': 1, '1': 2, true: 3, 'a b': 4, '': 5, 'multi\nline': 7 }
    const yaml = expectRoundTrip(value)
    expect(yaml).toContain("'test:unit': 1")
    expect(yaml).toContain("'true': 3")
    expect(yaml).toContain('"multi\\nline": 7')
  })

  it('tags a literal "<<" key as a string so it is never a merge key', () => {
    // Psych (GitLab) and yaml 2.x skip merging for a key tagged !!str; the
    // yaml 1.x parser available here ignores the tag in 1.1 mode, so only
    // the 1.2 read is asserted.
    const yaml = stringifyYAML([['value', { '<<': { a: 1 }, b: 2 }]])
    expect(yaml).toContain("!!str '<<':")
    expect(parse12(yaml)).toEqual({ value: { '<<': { a: 1 }, b: 2 } })
  })

  it('accepts the same object referenced twice (not a cycle)', () => {
    const shared = { a: 1 }
    expectRoundTrip({ one: shared, two: [shared, shared] })
  })

  it('accepts null-prototype objects', () => {
    const value = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'b' })
    expect(parse12(stringifyYAML([['x', value]]))).toEqual({ x: { a: 'b' } })
  })
})

describe('stringifyYAML — document', () => {
  it('separates top-level entries with a blank line and skips undefined ones', () => {
    expect(
      stringifyYAML([
        ['a', 1],
        ['skip', undefined],
        ['b', { c: 2 }],
      ]),
    ).toBe('a: 1\n\nb:\n  c: 2\n')
  })

  it('writes an empty document as {}', () => {
    expect(stringifyYAML([])).toBe('{}\n')
    expect(parse12(stringifyYAML([]))).toEqual({})
  })

  it('rejects duplicate top-level keys', () => {
    expect(() =>
      stringifyYAML([
        ['a', 1],
        ['a', 2],
      ]),
    ).toThrow('Duplicate top-level YAML key "a"')
  })
})

describe('stringifyYAML — unsupported values', () => {
  it('rejects circular structures', () => {
    const cyclic: Record<string, unknown> = { a: 1 }
    cyclic.self = cyclic
    expect(() => stringifyYAML([['x', cyclic]])).toThrow(TypeError)
    const list: unknown[] = []
    list.push(list)
    expect(() => stringifyYAML([['x', list]])).toThrow('circular')
  })

  it.each([
    ['function', () => 1],
    ['symbol', Symbol('s')],
    ['bigint', BigInt(1)],
    ['Date', new Date(0)],
    ['Map', new Map([['a', 1]])],
  ])('rejects a %s value', (_label, value) => {
    expect(() => stringifyYAML([['x', { field: value }]])).toThrow(TypeError)
  })

  it('rejects mapping keys longer than YAML allows', () => {
    expect(() => stringifyYAML([['x', { ['k'.repeat(1025)]: 1 }]])).toThrow(RangeError)
    expect(() => stringifyYAML([['x', { ['k'.repeat(1024)]: 1 }]])).not.toThrow()
  })
})

describe('stringifyYAML — seeded fuzz round-trip', () => {
  const alphabet = [
    'a',
    'b',
    'Z',
    ' ',
    ':',
    '#',
    '-',
    '?',
    "'",
    '"',
    '\n',
    '\t',
    '\r',
    '0',
    '1',
    '.',
    'e',
    '+',
    '*',
    '&',
    '!',
    '|',
    '>',
    '%',
    '@',
    '`',
    '[',
    ']',
    '{',
    '}',
    ',',
    '\\',
    '$',
    '<',
    '=',
    '~',
    'y',
    'n',
    'o',
    NEL,
    LINE_SEPARATOR,
    BOM,
  ]

  /**
   * Deterministic pseudo-random strings (linear congruential generator).
   *
   * @param count - How many strings to generate.
   * @returns The strings.
   */
  const generate = (count: number): string[] => {
    let state = 0x2f6b1d
    const next = (): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      return state
    }
    const out: string[] = []
    for (let index = 0; index < count; index += 1) {
      const length = next() % 8
      let value = ''
      for (let char = 0; char < length; char += 1) value += alphabet[next() % alphabet.length]
      out.push(value)
    }
    return out
  }

  it('round-trips 3000 adversarial strings as values, keys and nested items in both dialects', () => {
    const strings = generate(3000)
    let checked = 0
    for (const value of strings) {
      const document = { [value]: value, list: [value, { [value]: [value] }] }
      const yaml = stringifyYAML([['doc', document]])
      expect(parse12(yaml), `1.2: ${JSON.stringify(value)}\n${yaml}`).toEqual({ doc: document })
      // "<<" as a key is covered by its own test (yaml 1.x mis-merges it in 1.1 mode).
      if (value !== '<<') {
        expect(parse11(yaml), `1.1: ${JSON.stringify(value)}\n${yaml}`).toEqual({ doc: document })
      }
      checked += 1
    }
    expect(checked).toBe(3000)
  })
})
