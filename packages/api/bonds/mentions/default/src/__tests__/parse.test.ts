/**
 * Tests for `parse()` and `extractHandles()`: which `@` sequences are
 * mentions, their offsets, code skipping, limits and validation.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import type { MentionMatch } from '@molecule/api-mentions'

import {
  extractHandles,
  MAX_DISPLAY_NAME_LENGTH,
  MAX_HANDLE_LENGTH,
  MAX_ID_LENGTH,
  normalizeHandle,
  parse,
} from '../parse.js'

const handles = (text: string): string[] => parse(text).map((match) => match.handle)

/** Every match's offsets must slice the input back to its `raw`. */
const expectConsistent = (text: string, matches: MentionMatch[]): void => {
  for (const match of matches) expect(text.slice(match.start, match.end)).toBe(match.raw)
}

describe('plain @handle mentions', () => {
  it('finds a handle with its offsets', () => {
    expect(parse('hi @alice!')).toEqual([{ raw: '@alice', handle: 'alice', start: 3, end: 9 }])
  })

  it('finds mentions at the start, end and next to punctuation', () => {
    const text = '@a, (@b) "@c" [@d] *@e* @f: @g; ¡@h! —@i @j'
    expect(handles(text)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'])
    expectConsistent(text, parse(text))
  })

  it('keeps the handle as written (no lowercasing in parse)', () => {
    expect(handles('ping @Alice_Smith')).toEqual(['Alice_Smith'])
  })

  it('allows single dots and hyphens inside a handle but never at its end', () => {
    expect(handles('@jane.doe @mary-jane @a.b-c.d')).toEqual(['jane.doe', 'mary-jane', 'a.b-c.d'])
    expect(handles('Thanks @alice. And @bob-, @carol...')).toEqual(['alice', 'bob', 'carol'])
    expect(parse('@ann.')).toEqual([{ raw: '@ann', handle: 'ann', start: 0, end: 4 }])
  })

  it('stops at a doubled separator', () => {
    expect(handles('@a..b @c--d @e.-f')).toEqual(['a', 'c', 'e'])
  })

  it('accepts digits and underscores anywhere, including first', () => {
    expect(handles('@_private @42 @user_1 @9lives')).toEqual(['_private', '42', 'user_1', '9lives'])
  })

  it('accepts Unicode letters, digits and combining marks', () => {
    expect(handles('merci @José et @Zoë, @李雷 @Ελένη')).toEqual(['José', 'Zoë', '李雷', 'Ελένη'])
    // "é" written as e + U+0301 combining acute accent.
    const decomposed = `@Jose${String.fromCodePoint(0x301)}`
    expect(handles(decomposed)).toEqual([decomposed.slice(1)])
  })

  it('accepts astral-plane letters in handles', () => {
    const handle = `${String.fromCodePoint(0x1d49c)}bc`
    const text = `hi @${handle} ok`
    expect(handles(text)).toEqual([handle])
    expectConsistent(text, parse(text))
  })

  it('ignores a lone @, an @ before whitespace or punctuation, and @ followed by a mark', () => {
    expect(parse('@ alice, @, @@, @!, @. @-x')).toEqual([])
    expect(parse(`@${String.fromCodePoint(0x301)}x`)).toEqual([])
    expect(parse('@')).toEqual([])
    expect(parse('')).toEqual([])
  })

  it('accepts a handle of exactly MAX_HANDLE_LENGTH code points', () => {
    const handle = 'a'.repeat(MAX_HANDLE_LENGTH)
    expect(handles(`@${handle}`)).toEqual([handle])
    const dotted = `${'a.'.repeat(MAX_HANDLE_LENGTH / 2 - 1)}ab`
    expect(dotted).toHaveLength(MAX_HANDLE_LENGTH)
    expect(handles(`@${dotted}`)).toEqual([dotted])
  })

  it('rejects a longer handle whole instead of truncating it', () => {
    expect(parse(`@${'a'.repeat(MAX_HANDLE_LENGTH + 1)}`)).toEqual([])
    expect(parse(`@${'a'.repeat(500)} @ok`).map((match) => match.handle)).toEqual(['ok'])
    expect(parse(`@${'a-'.repeat(MAX_HANDLE_LENGTH)}b`)).toEqual([])
  })

  it('counts code points, not UTF-16 units, toward the length limit', () => {
    const astral = String.fromCodePoint(0x1d49c).repeat(MAX_HANDLE_LENGTH)
    expect(astral).toHaveLength(MAX_HANDLE_LENGTH * 2)
    expect(handles(`@${astral}`)).toEqual([astral])
    expect(parse(`@${astral}${String.fromCodePoint(0x1d49c)}`)).toEqual([])
  })
})

describe('what is not a plain mention', () => {
  it('skips email addresses', () => {
    expect(parse('mail user@example.com or first.last+tag@sub.example.co.uk')).toEqual([])
    expect(parse('jane_doe@example.com, 42@example.com')).toEqual([])
  })

  it('skips an @ right after a letter, digit, mark or underscore in any script', () => {
    expect(parse('josé@example.com 李@x Zoé@y a_@b 9@c')).toEqual([])
    expect(parse(`${String.fromCodePoint(0x1d49c)}@x`)).toEqual([])
  })

  it('skips an @ right after @ . / \\ + - = % &', () => {
    for (const before of ['@', '.', '/', '\\', '+', '-', '=', '%', '&']) {
      expect(parse(`${before}@alice`), `after ${before}`).toEqual([])
    }
  })

  it('finds mentions inside Markdown emphasis and strikethrough', () => {
    expect(handles('*@a* **@b** ~~@c~~ ~@d~')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('skips @ in URL paths and query strings', () => {
    expect(parse('https://medium.com/@alice and https://x.test/?u=@bob')).toEqual([])
  })

  it('skips a handle followed by @ (remote address) or / (package, path)', () => {
    expect(parse('follow @alice@example.social')).toEqual([])
    expect(parse('install @molecule/api-bond')).toEqual([])
    expect(parse('see @alice.com/path')).toEqual([])
  })

  it('still finds mentions followed by other punctuation', () => {
    expect(handles("@alice's @bob: @carol? @dave) @erin] @frank>")).toEqual([
      'alice',
      'bob',
      'carol',
      'dave',
      'erin',
      'frank',
    ])
  })

  it('finds the next mention after a rejected candidate', () => {
    expect(handles('user@example.com cc @alice')).toEqual(['alice'])
  })
})

describe('structured @[Display Name](id) mentions', () => {
  it('finds a structured mention with id, display name and offsets', () => {
    expect(parse('ask @[Bob Smith](user_42) now')).toEqual([
      {
        raw: '@[Bob Smith](user_42)',
        handle: 'user_42',
        id: 'user_42',
        displayName: 'Bob Smith',
        start: 4,
        end: 25,
      },
    ])
  })

  it('accepts UUIDs, colons, dots and hyphens in ids', () => {
    const id = '3f2b8c1e-9d4a-4c6b-8e7f-1a2b3c4d5e6f'
    expect(parse(`@[A](${id}) @[B](user:7) @[C](v1.2)`).map((match) => match.id)).toEqual([
      id,
      'user:7',
      'v1.2',
    ])
  })

  it('trims the display name and keeps punctuation and other scripts in it', () => {
    expect(parse("@[  Zoë O'Brien (QA) ](u1)")[0]).toMatchObject({
      displayName: "Zoë O'Brien (QA)",
      id: 'u1',
    })
  })

  it('is recognized right after a letter (the syntax is explicit)', () => {
    expect(parse('hey@[Jane](u1)')).toMatchObject([{ id: 'u1', start: 3 }])
  })

  it('treats mentions inside a display name as part of it', () => {
    const matches = parse('@[Team @alice lead](u1) and @bob')
    expect(matches.map((match) => match.handle)).toEqual(['u1', 'bob'])
    expect(matches[0].displayName).toBe('Team @alice lead')
  })

  it('mixes with plain mentions in text order', () => {
    const text = '@alice, @[Bob](u2), @carol'
    expect(handles(text)).toEqual(['alice', 'u2', 'carol'])
    expectConsistent(text, parse(text))
  })

  it('rejects malformed structured mentions', () => {
    expect(parse('@[](u1)')).toEqual([])
    expect(parse('@[   ](u1)')).toEqual([])
    expect(parse('@[Jane]()')).toEqual([])
    expect(parse('@[Jane](u 1)')).toEqual([])
    expect(parse('@[Jane](javascript:alert(1))')).toEqual([])
    expect(parse('@[Jane](u1')).toEqual([])
    expect(parse('@[Jane] (u1)')).toEqual([])
    expect(parse('@[Ja\nne](u1)')).toEqual([])
    expect(parse('@[Ja[n]e](u1)')).toEqual([])
    expect(parse('\\@[Jane](u1)')).toEqual([])
  })

  it('enforces the display-name and id length limits', () => {
    const name = 'n'.repeat(MAX_DISPLAY_NAME_LENGTH)
    const id = 'i'.repeat(MAX_ID_LENGTH)
    expect(parse(`@[${name}](${id})`)).toMatchObject([{ displayName: name, id }])
    expect(parse(`@[${name}n](u1)`)).toEqual([])
    expect(parse(`@[Jane](${id}i)`)).toEqual([])
  })

  it('finds a nested structured mention when the outer one is malformed', () => {
    expect(parse('@[a @[b](x)](y)')).toMatchObject([{ id: 'x', displayName: 'b' }])
  })
})

describe('code blocks and inline code', () => {
  it('skips mentions in inline code spans', () => {
    expect(handles('ping @alice, not `@bob` or ``@carol ` x``, then @dave')).toEqual([
      'alice',
      'dave',
    ])
  })

  it('skips mentions in fenced code blocks (backticks and tildes)', () => {
    const text = [
      '@before',
      '```ts',
      'const a = "@inside"',
      '```',
      '~~~',
      '@tilde',
      '~~~',
      '@after',
    ].join('\n')
    expect(handles(text)).toEqual(['before', 'after'])
  })

  it('treats an unclosed fence as running to the end of the text', () => {
    expect(handles('@a\n```\n@b\n@c')).toEqual(['a'])
  })

  it('closes a fence only with a run of the same character at least as long', () => {
    expect(handles('````\n@a\n```\n@b\n~~~~\n@c\n````\n@d')).toEqual(['d'])
  })

  it('does not close a fence with a line that has text after the marker', () => {
    expect(handles('```\n@a\n``` not a close\n@b\n```\n@c')).toEqual(['c'])
  })

  it('accepts indented fences, CRLF line ends and an info string', () => {
    expect(handles('@a\r\n   ```js\r\n@b\r\n   ```\r\n@c')).toEqual(['a', 'c'])
    expect(handles('- item\n      ```\n      @x\n      ```\n@y')).toEqual(['y'])
  })

  it('does not open a backtick fence whose info string has a backtick', () => {
    expect(handles('``` @a `x`\n@b')).toEqual(['a', 'b'])
  })

  it('leaves an unmatched backtick literal', () => {
    expect(handles('a ` b @alice')).toEqual(['alice'])
    expect(handles('``@alice`')).toEqual(['alice'])
  })

  it('does not let a code span cross a blank line', () => {
    expect(handles('use ` carefully\n\n@alice see `this`')).toEqual(['alice'])
    expect(handles('one `\n@alice\n` two')).toEqual([])
  })

  it('does not open a code span at a backslash-escaped backtick', () => {
    expect(handles('\\`@alice`')).toEqual(['alice'])
    // The escaped backtick is literal, so the span is "` and `" and both mentions are outside it.
    expect(handles('\\`@alice` and `@bob`')).toEqual(['alice', 'bob'])
    // An escaped backslash does not escape the backtick after it.
    expect(handles('\\\\`@alice`')).toEqual([])
    // Only the first backtick of an escaped run is literal: "\``@a``" opens a one-backtick span.
    expect(handles('\\``@alice` @bob')).toEqual(['bob'])
  })

  it('does not let a code span cross a fenced block', () => {
    expect(handles('a ` @x\n```\ncode\n```\n@y `')).toEqual(['x', 'y'])
  })

  it('rejects a structured mention whose closing ](id) is inside a code span', () => {
    expect(parse('@[Jane `x](u1) and `y`')).toEqual([])
    expect(parse('@[Jane `x](u1)`')).toEqual([])
  })

  it('keeps a structured mention whose display name contains a whole code span', () => {
    expect(parse('@[Jane `QA`](u1) `@b` @c')).toMatchObject([
      { displayName: 'Jane `QA`', id: 'u1' },
      { handle: 'c' },
    ])
  })

  it('includes mentions in code when ignoreCodeBlocks is false', () => {
    expect(
      parse('`@a`\n```\n@b\n```', { ignoreCodeBlocks: false }).map((match) => match.handle),
    ).toEqual(['a', 'b'])
    expect(handles('`@a`')).toEqual([])
    expect(parse('`@a`', { ignoreCodeBlocks: true })).toEqual([])
  })
})

describe('maxMentions', () => {
  it('returns at most maxMentions matches, the first ones', () => {
    expect(parse('@a @b @c', { maxMentions: 2 }).map((match) => match.handle)).toEqual(['a', 'b'])
    expect(parse('@a @b @c', { maxMentions: 0 })).toEqual([])
    expect(parse('@a @b', { maxMentions: 5 })).toHaveLength(2)
  })

  it('throws a RangeError for a negative, fractional or non-finite limit', () => {
    for (const maxMentions of [-1, 1.5, Number.NaN, Infinity, 2 ** 53]) {
      expect(() => parse('@a', { maxMentions })).toThrow(RangeError)
      expect(() => extractHandles('@a', { maxMentions })).toThrow(RangeError)
    }
  })
})

describe('input validation', () => {
  it('throws a TypeError for non-string text', () => {
    expect(() => parse(undefined as unknown as string)).toThrow(
      /parse\(\) expects text to be a string, got undefined/,
    )
    expect(() => extractHandles(42 as unknown as string)).toThrow(TypeError)
  })

  it('throws a TypeError for non-object options or wrongly typed values', () => {
    expect(() => parse('@a', null as unknown as undefined)).toThrow(
      /options to be an object, got null/,
    )
    expect(() => parse('@a', [] as unknown as undefined)).toThrow(/got an array/)
    expect(() => parse('@a', { maxMentions: '3' as unknown as number })).toThrow(TypeError)
    expect(() => parse('@a', { ignoreCodeBlocks: 'no' as unknown as boolean })).toThrow(
      /ignoreCodeBlocks to be a boolean/,
    )
  })

  it('never mutates the options object', () => {
    const options = Object.freeze({ maxMentions: 1, ignoreCodeBlocks: false })
    expect(parse('@a @b', options)).toHaveLength(1)
  })
})

describe('extractHandles', () => {
  it('returns distinct lowercased handles in order of first appearance', () => {
    expect(extractHandles('@Bob @alice @ALICE @bob @Carol')).toEqual(['bob', 'alice', 'carol'])
  })

  it('includes structured mention ids, lowercased, and dedupes against plain handles', () => {
    expect(extractHandles('@[Alice](Alice) @alice @[Bob](USER_2)')).toEqual(['alice', 'user_2'])
  })

  it('normalizes to NFC so composed and decomposed spellings match', () => {
    const decomposed = `@Jose${String.fromCodePoint(0x301)}`
    expect(extractHandles(`@José ${decomposed} @JOSÉ`)).toEqual(['josé'])
    expect(normalizeHandle(decomposed.slice(1))).toBe('josé')
  })

  it('caps the number of DISTINCT handles with maxMentions', () => {
    const text = `${'@alice '.repeat(10)}@bob @carol`
    expect(extractHandles(text, { maxMentions: 2 })).toEqual(['alice', 'bob'])
    expect(extractHandles(text, { maxMentions: 0 })).toEqual([])
  })

  it('skips code and emails like parse()', () => {
    expect(extractHandles('`@a` user@example.com\n```\n@b\n```\n@c')).toEqual(['c'])
    expect(extractHandles('`@a`', { ignoreCodeBlocks: false })).toEqual(['a'])
  })
})
