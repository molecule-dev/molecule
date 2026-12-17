/**
 * Tests for the NQL and paging builders.
 *
 * The NQL cases run every built filter through Ghost's own lexer rules —
 * the INITIAL-state rules of `@tryghost/nql-lang` 0.8.2 (`dist/parser.js`),
 * copied verbatim and applied the way its jison lexer applies them (first
 * matching rule wins) — so "safe to quote" is checked against the grammar
 * Ghost parses, not against the escaper's own idea of it.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  assertFieldPath,
  assertResource,
  canQuoteNql,
  filterClauses,
  GHOST_DEFAULT_ORDER,
  GHOST_MAX_PAGE_SIZE,
  localeTagClause,
  orderParam,
  planPages,
  quoteNql,
  resolvePaging,
} from '../query.js'

/**
 * `@tryghost/nql-lang` 0.8.2 lexer rules active in the INITIAL state, in rule
 * order. The sources are the generated regexes' text, unchanged, so they are
 * kept as raw strings rather than re-escaped regex literals.
 */
const NQL_RULES: [RegExp, string | null][] = (
  [
    [String.raw`^(?:\s+)`, null],
    [
      String.raw`^(?:(?:null|NULL|Null)(?!(\\(['"\+\,\(\)\>\<=\[\]\~\^\$])|([^\s'"\+\,\(\)\>\<=\[\]\~]))))`,
      'NULL',
    ],
    [
      String.raw`^(?:(?:true|TRUE|True)(?!(\\(['"\+\,\(\)\>\<=\[\]\~\^\$])|([^\s'"\+\,\(\)\>\<=\[\]\~]))))`,
      'TRUE',
    ],
    [
      String.raw`^(?:(?:false|FALSE|False)(?!(\\(['"\+\,\(\)\>\<=\[\]\~\^\$])|([^\s'"\+\,\(\)\>\<=\[\]\~]))))`,
      'FALSE',
    ],
    [String.raw`^(?:[a-zA-Z_][a-zA-Z0-9_\.]*[:])`, 'PROP'],
    [String.raw`^(?:[0-9]+(\.[0-9]+)?\b(?![\-]))`, 'NUMBER'],
    [String.raw`^(?:\[)`, 'LBRACKET'],
    [String.raw`^(?:\])`, 'RBRACKET'],
    [String.raw`^(?:now(?=[-+]\d+[dwMyhms](?:([\+\,\(\)\[\]])|$)))`, 'NOW'],
    [
      String.raw`^(?:([^\s'"\+\,\(\)\>\<=\[\]\~\-])(\\(['"\+\,\(\)\>\<=\[\]\~\^\$])|([^\s'"\+\,\(\)\>\<=\[\]\~]))*)`,
      'LITERAL',
    ],
    [String.raw`^(?:['](\\['"]|[^'"])+?['])`, 'STRING'],
    [String.raw`^(?:\()`, 'LPAREN'],
    [String.raw`^(?:\))`, 'RPAREN'],
    [String.raw`^(?:,)`, 'OR'],
    [String.raw`^(?:\+)`, 'AND'],
    [String.raw`^(?:-)`, 'NOT'],
    [String.raw`^(?:>=)`, 'GTE'],
    [String.raw`^(?:<=)`, 'LTE'],
    [String.raw`^(?:>)`, 'GT'],
    [String.raw`^(?:<)`, 'LT'],
    [String.raw`^(?:~\^)`, 'STARTSWITH'],
    [String.raw`^(?:~\$)`, 'ENDSWITH'],
    [String.raw`^(?:~)`, 'CONTAINS'],
  ] satisfies [string, string | null][]
).map(([source, token]) => [new RegExp(source), token])

/**
 * Splits a filter into NQL tokens with nql-lang's rules.
 * @param filter - The filter text.
 * @returns The tokens.
 */
const lex = (filter: string): { token: string; text: string }[] => {
  const tokens: { token: string; text: string }[] = []
  let rest = filter
  while (rest !== '') {
    const rule = NQL_RULES.find(([pattern]) => pattern.test(rest))
    if (!rule) throw new Error(`NQL lexer error at ${JSON.stringify(rest.slice(0, 20))}`)
    const text = rest.match(rule[0])?.[0] ?? ''
    if (rule[1]) tokens.push({ token: rule[1], text })
    rest = rest.slice(text.length)
  }
  return tokens
}

/**
 * Reads a STRING token's value the way nql-lang's grammar does: strip the
 * quotes, then unescape `\'` and `\"`.
 * @param text - The STRING token.
 * @returns The value.
 */
const stringValue = (text: string): string => text.replace(/^'|'$/g, '').replace(/\\(['"])/g, '$1')

/**
 * Parses an AND-only equality filter (`a:'x'+b:true`) the way NQL would,
 * failing on any other token sequence — an OR, a NOT, an operator, a
 * literal — which is exactly what an injection would produce.
 * @param filter - The filter text.
 * @returns The clauses as `[property, value]` pairs.
 */
const parseEqualityFilter = (filter: string): [string, string | boolean][] => {
  const tokens = lex(filter)
  const clauses: [string, string | boolean][] = []
  for (let index = 0; index < tokens.length; index += 3) {
    const [prop, value, joiner] = [tokens[index], tokens[index + 1], tokens[index + 2]]
    expect(prop?.token).toBe('PROP')
    expect(['STRING', 'TRUE', 'FALSE']).toContain(value?.token)
    if (joiner) expect(joiner.token).toBe('AND')
    if (!prop || !value) throw new Error('unreachable')
    clauses.push([
      prop.text.slice(0, -1),
      value.token === 'STRING' ? stringValue(value.text) : value.token === 'TRUE',
    ])
  }
  return clauses
}

/**
 * A small deterministic PRNG (mulberry32), so the fuzz cases are the same on every run.
 * @param seed - The seed.
 * @returns A function returning numbers in [0, 1).
 */
const random = (seed: number): (() => number) => {
  let state = seed
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const ADVERSARIAL = [
  "x'+id:-null",
  "x\\'+id:-null",
  "x\\\\'+id:-null,tag:y",
  "'",
  '"',
  "\\'",
  '\\"',
  "''",
  'a\\b',
  '\\\\x',
  '+,()><=[]~^$-:',
  'now-1d',
  'null',
  'true',
  ' leading and trailing ',
  'tab\tand\nnewline',
  'héllo wörld ✓',
  '%2B%27',
  'it\'s a "quote"',
]

describe('quoteNql', () => {
  it.each(ADVERSARIAL)('keeps %j as exactly one quoted value between other clauses', (value) => {
    const filter = `tag:${quoteNql(value, 'v')}+slug:${quoteNql(value, 'v')}+featured:true`

    expect(parseEqualityFilter(filter)).toEqual([
      ['tag', value],
      ['slug', value],
      ['featured', true],
    ])
  })

  it('round-trips random strings of NQL metacharacters through the NQL lexer', () => {
    const next = random(20261217)
    const alphabet = ["'", '"', '\\', '+', ',', '(', ')', '-', ':', '~', ' ', 'a', '1']
    let checked = 0
    for (let run = 0; run < 3000; run++) {
      const length = 1 + Math.floor(next() * 12)
      const value = Array.from(
        { length },
        () => alphabet[Math.floor(next() * alphabet.length)],
      ).join('')
      if (!canQuoteNql(value)) {
        expect(() => quoteNql(value, 'v')).toThrow(TypeError)
        continue
      }
      const filter = `a:${quoteNql(value, 'v')}+b:${quoteNql(`${value}z`, 'v')}+c:false`
      expect(parseEqualityFilter(filter)).toEqual([
        ['a', value],
        ['b', `${value}z`],
        ['c', false],
      ])
      checked++
    }
    expect(checked).toBeGreaterThan(2000)
  })

  it('refuses a value ending in a backslash, which would swallow its closing quote', () => {
    // Why the guard exists: written naively, the backslash escapes the closing
    // quote and the NEXT value is lexed as raw NQL — here an OR that matches everything.
    const naive = `a:'x\\'+b:',id:-null+c:x\\'`
    expect(lex(naive).map(({ token }) => token)).toContain('OR')

    expect(canQuoteNql('x\\')).toBe(false)
    expect(() => quoteNql('x\\', 'filters.title')).toThrow(/filters\.title ends with a backslash/)
  })

  it('refuses the empty string, which NQL cannot quote', () => {
    expect(() => lex("a:''")).toThrow(/NQL lexer error/)
    expect(canQuoteNql('')).toBe(false)
    expect(() => quoteNql('', 'filters.title')).toThrow(/filters\.title is an empty string/)
  })
})

describe('filterClauses', () => {
  it('writes strings and numbers as quoted values and booleans bare', () => {
    const clauses = filterClauses({
      tag: 'news',
      'authors.slug': 'jane',
      reading_time: 5,
      visibility: 'public',
      email_only: false,
    })

    expect(clauses).toEqual([
      "tag:'news'",
      "authors.slug:'jane'",
      "reading_time:'5'",
      "visibility:'public'",
      'email_only:false',
    ])
    expect(parseEqualityFilter(clauses.join('+'))).toEqual([
      ['tag', 'news'],
      ['authors.slug', 'jane'],
      ['reading_time', '5'],
      ['visibility', 'public'],
      ['email_only', false],
    ])
  })

  it.each([
    [true, 'featured:true'],
    [false, 'featured:false'],
    ['true', 'featured:true'],
    ['false', 'featured:false'],
  ])('sends featured %j as a bare boolean', (value, clause) => {
    expect(filterClauses({ featured: value })).toEqual([clause])
  })

  it.each(['yes', 1, 'TRUE', ''])('refuses featured %j', (value) => {
    expect(() => filterClauses({ featured: value })).toThrow(
      /filters\.featured must be true or false/,
    )
  })

  it.each(['tag:-x', 'tag+id', 'a b', '1st', 'tags..slug', 'tag)', "tag'", '', '-tag'])(
    'refuses the filter key %j before it can add NQL syntax',
    (key) => {
      expect(() => filterClauses({ [key]: 'x' })).toThrow(/filters key must be a field name/)
    },
  )

  it.each([[null], [[1]], [{ a: 1 }], [Number.NaN], [Number.POSITIVE_INFINITY]])(
    'refuses the value %j',
    (value) => {
      expect(() => filterClauses({ title: value as unknown as string })).toThrow(
        /filters\.title must be a string, a finite number or a boolean/,
      )
    },
  )

  it('refuses filters that are not an object', () => {
    expect(() => filterClauses(['tag'] as unknown as Record<string, string>)).toThrow(
      /filters must be an object/,
    )
  })

  it('returns no clauses without filters', () => {
    expect(filterClauses(undefined)).toEqual([])
    expect(filterClauses({})).toEqual([])
  })
})

describe('resource, field and locale checks', () => {
  it('accepts the four Content API resources and names them when refusing anything else', () => {
    for (const resource of ['posts', 'pages', 'tags', 'authors']) {
      expect(assertResource(resource, 'contentType')).toBe(resource)
    }
    for (const value of ['post', 'Posts', 'settings', 'tiers', '', 7]) {
      expect(() => assertResource(value, 'contentType')).toThrow(
        /contentType must be a Ghost Content API resource — 'posts', 'pages', 'tags', 'authors'/,
      )
    }
  })

  it('accepts dotted field paths only', () => {
    expect(assertFieldPath('primary_tag.slug', 'f')).toBe('primary_tag.slug')
    expect(() => assertFieldPath('primary_tag.', 'f')).toThrow(TypeError)
    expect(() => assertFieldPath(5, 'f')).toThrow(TypeError)
  })

  it("maps a locale onto Ghost's #<locale> internal tag slug", () => {
    expect(localeTagClause('de')).toBe("tag:'hash-de'")
    expect(localeTagClause('pt-BR')).toBe("tag:'hash-pt-br'")
    expect(parseEqualityFilter(localeTagClause('zh-Hant-TW'))).toEqual([['tag', 'hash-zh-hant-tw']])
    for (const locale of ['pt_BR', 'de-', 'en US', "de'", '*']) {
      expect(() => localeTagClause(locale)).toThrow(/locale must be a language tag/)
    }
  })
})

describe('orderParam', () => {
  it('orders by most recently updated, then id, by default', () => {
    expect(orderParam(undefined)).toBe(GHOST_DEFAULT_ORDER)
    expect(GHOST_DEFAULT_ORDER).toBe('updated_at desc,id asc')
  })

  it('breaks ties on id', () => {
    expect(orderParam({ field: 'published_at', direction: 'desc' })).toBe(
      'published_at desc,id asc',
    )
    expect(orderParam({ field: 'title', direction: 'asc' })).toBe('title asc,id asc')
    expect(orderParam({ field: 'id', direction: 'desc' })).toBe('id desc')
  })

  it('refuses an invalid field, direction or shape', () => {
    expect(() => orderParam({ field: 'title desc,id', direction: 'asc' })).toThrow(
      /orderBy\.field must be a field name/,
    )
    expect(() => orderParam({ field: 'title', direction: 'DESC' as unknown as 'desc' })).toThrow(
      /orderBy\.direction must be 'asc' or 'desc'/,
    )
    expect(() => orderParam(null as unknown as undefined)).toThrow(/orderBy must be/)
  })
})

describe('resolvePaging', () => {
  it('defaults to 100 entries from the start', () => {
    expect(resolvePaging(undefined, undefined)).toEqual({ limit: 100, offset: 0 })
  })

  it('accepts 0 to 1000', () => {
    expect(resolvePaging(0, 5)).toEqual({ limit: 0, offset: 5 })
    expect(resolvePaging(1000, 0)).toEqual({ limit: 1000, offset: 0 })
  })

  it.each([[-1], [1001], [1.5], [Number.NaN]])('refuses limit %j', (limit) => {
    expect(() => resolvePaging(limit, 0)).toThrow(RangeError)
  })

  it.each([[-1], [0.5], [Number.MAX_SAFE_INTEGER]])('refuses offset %j', (offset) => {
    expect(() => resolvePaging(10, offset)).toThrow(RangeError)
  })
})

describe('planPages', () => {
  /**
   * Checks that a plan's pages cover the window and respect Ghost's page cap.
   * @param offset - The window start.
   * @param limit - The window length.
   */
  const expectCovers = (offset: number, limit: number): void => {
    const plan = planPages(offset, limit)
    expect(plan.size).toBeGreaterThanOrEqual(1)
    expect(plan.size).toBeLessThanOrEqual(GHOST_MAX_PAGE_SIZE)
    const start = (plan.firstPage - 1) * plan.size
    const end = plan.lastPage * plan.size
    expect(start).toBeLessThanOrEqual(offset)
    expect(end).toBeGreaterThanOrEqual(offset + limit)
  }

  it('reads an aligned window as one page of the requested size', () => {
    expect(planPages(0, 10)).toEqual({ size: 10, firstPage: 1, lastPage: 1 })
    expect(planPages(20, 10)).toEqual({ size: 10, firstPage: 3, lastPage: 3 })
    expect(planPages(0, 100)).toEqual({ size: 100, firstPage: 1, lastPage: 1 })
  })

  it('grows the page size until an unaligned window fits in one request', () => {
    expect(planPages(5, 10)).toEqual({ size: 15, firstPage: 1, lastPage: 1 })
    // Sizes 11-14 all split 95..104 across two pages; page 7 of 15 is 90..104.
    expect(planPages(95, 10)).toEqual({ size: 15, firstPage: 7, lastPage: 7 })
  })

  it('reads 100-record pages when the window cannot fit in one request', () => {
    expect(planPages(0, 250)).toEqual({ size: 100, firstPage: 1, lastPage: 3 })
    expect(planPages(150, 1000)).toEqual({ size: 100, firstPage: 2, lastPage: 12 })
    expect(planPages(99, 100)).toEqual({ size: 100, firstPage: 1, lastPage: 2 })
  })

  it('reads one record for limit 0 (the total only)', () => {
    expect(planPages(40, 0)).toEqual({ size: 1, firstPage: 1, lastPage: 1 })
  })

  it('covers every window', () => {
    for (let offset = 0; offset <= 260; offset += 13) {
      for (const limit of [1, 2, 7, 15, 50, 99, 100, 101, 333, 1000]) expectCovers(offset, limit)
    }
  })
})
