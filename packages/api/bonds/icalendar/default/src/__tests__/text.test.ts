import { describe, expect, it } from 'vitest'

import { ICalendarError } from '../errors.js'
import {
  assertNoControlChars,
  decodeParamValue,
  escapeText,
  isAbsoluteUrl,
  isEmailAddress,
  isParamText,
  quoteParamValue,
  splitTextList,
  stripControlChars,
  unescapeText,
} from '../text.js'

describe('escapeText', () => {
  it('escapes backslash, semicolon and comma', () => {
    expect(escapeText('a\\b;c,d')).toBe('a\\\\b\\;c\\,d')
  })

  it('escapes the backslash before anything else (no double escaping)', () => {
    expect(escapeText('\\,')).toBe('\\\\\\,')
  })

  it('turns every line break into the two characters \\n', () => {
    expect(escapeText('a\r\nb\nc\rd\u0085e\u2028f\u2029g')).toBe('a\\nb\\nc\\nd\\ne\\nf\\ng')
  })

  it('keeps tabs, drops other control characters', () => {
    expect(escapeText('a\tb\u0000c\u0007d\u001be\u007ff')).toBe('a\tbcdef')
  })

  it('keeps colons, quotes and non-ASCII text', () => {
    expect(escapeText('Time: "now" — 会議 🚀')).toBe('Time: "now" — 会議 🚀')
  })

  it('never lets a forged property survive as its own line', () => {
    const escaped = escapeText('Hi\r\nATTENDEE:mailto:evil@example.com\r\nEND:VEVENT')
    expect(escaped).not.toMatch(/[\r\n]/)
    expect(escaped).toBe('Hi\\nATTENDEE:mailto:evil@example.com\\nEND:VEVENT')
  })
})

describe('unescapeText', () => {
  it('reverses escapeText', () => {
    for (const value of ['a\\b;c,d', 'line1\nline2', '\\n literal', 'trailing\\', '']) {
      expect(unescapeText(escapeText(value))).toBe(value.replace(/\r\n?/g, '\n'))
    }
  })

  it('reads \\N as a newline and an unknown escape as its character', () => {
    expect(unescapeText('a\\Nb\\:c\\"d')).toBe('a\nb:c"d')
  })

  it('keeps a lone trailing backslash', () => {
    expect(unescapeText('a\\')).toBe('a\\')
  })
})

describe('splitTextList', () => {
  it('splits on unescaped commas only and unescapes each value', () => {
    expect(splitTextList('Work,Q3\\, planning,a\\\\,b')).toEqual([
      'Work',
      'Q3, planning',
      'a\\',
      'b',
    ])
  })

  it('drops empty values', () => {
    expect(splitTextList(',a,,b,')).toEqual(['a', 'b'])
  })
})

describe('quoteParamValue / decodeParamValue (RFC 6868)', () => {
  it('always quotes and caret-encodes ^ and "', () => {
    expect(quoteParamValue('Ann "The Boss" ^_^')).toBe(`"Ann ^'The Boss^' ^^_^^"`)
  })

  it('keeps ; : , inside the quotes', () => {
    expect(quoteParamValue('Smith, Alex; Ops: Lead')).toBe('"Smith, Alex; Ops: Lead"')
  })

  it('collapses line breaks and control characters to one space (never a raw line break)', () => {
    const quoted = quoteParamValue('Ann\r\nATTENDEE:mailto:x@y.z\u0000')
    expect(quoted).toBe('"Ann ATTENDEE:mailto:x@y.z"')
    expect(quoted).not.toMatch(/[\r\n]/)
  })

  it('round-trips through decodeParamValue', () => {
    for (const name of ['Ann "The Boss" ^_^', 'Smith, Alex', 'Zoë 🚀', 'caret^n not newline']) {
      expect(decodeParamValue(quoteParamValue(name))).toBe(name)
    }
  })

  it('decodes ^n to a newline and leaves unknown caret pairs alone', () => {
    expect(decodeParamValue('"a^nb^xc"')).toBe('a\nb^xc')
  })

  it('reads unquoted values as-is', () => {
    expect(decodeParamValue('REQ-PARTICIPANT')).toBe('REQ-PARTICIPANT')
  })
})

describe('isParamText', () => {
  it('accepts IANA zone names', () => {
    expect(isParamText('America/Argentina/Buenos_Aires')).toBe(true)
    expect(isParamText('Etc/GMT+5')).toBe(true)
  })

  it('rejects quotes, separators and line breaks', () => {
    for (const value of ['a"b', 'a;b', 'a:b', 'a,b', 'a\nb', 'a\rb', 'a\u2028b']) {
      expect(isParamText(value)).toBe(false)
    }
  })
})

describe('assertNoControlChars', () => {
  it('passes clean values', () => {
    expect(() => assertNoControlChars('event-1@example.com', 'uid')).not.toThrow()
  })

  it.each(['\r', '\n', '\t', '\u0000', '\u007f', '\u0085', '\u2028'])(
    'rejects %j with the field name',
    (char) => {
      let thrown: unknown
      try {
        assertNoControlChars(`a${char}b`, 'events[0].uid')
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(ICalendarError)
      expect(thrown).toMatchObject({ code: 'invalid-input', field: 'events[0].uid' })
    },
  )
})

describe('stripControlChars', () => {
  it('returns a clean value unchanged', () => {
    expect(stripControlChars('event-1@example.com')).toBe('event-1@example.com')
  })

  it('removes every character assertNoControlChars refuses', () => {
    const value = 'a\r\nb\tc\u0000d\u007fe\u0085f\u2028g\u2029h'
    expect(stripControlChars(value)).toBe('abcdefgh')
    expect(() => assertNoControlChars(stripControlChars(value), 'uid')).not.toThrow()
  })
})

describe('isEmailAddress', () => {
  it.each([
    'a@example.com',
    'first.last+tag@sub.example.co.uk',
    'c_1a2b@group.calendar.google.com',
    'ü@例え.jp',
  ])('accepts %j', (value) => {
    expect(isEmailAddress(value)).toBe(true)
  })

  it.each(['', 'a', 'a@', '@b', 'a@b@c', 'a b@c', '<a@b>', '"a"@b', 'a@b\u0000', 'a@b\u2028'])(
    'rejects %j',
    (value) => {
      expect(isEmailAddress(value)).toBe(false)
    },
  )
})

describe('isAbsoluteUrl', () => {
  it.each([
    'https://example.com/a?b=1&c=2,3;d',
    'http://localhost:3000/',
    'mailto:a@example.com',
    'webcal://example.com/feed.ics',
  ])('accepts %j', (value) => {
    expect(isAbsoluteUrl(value)).toBe(true)
  })

  it.each([
    '',
    'example.com',
    '/events/42',
    'https://example.com/a b',
    'https://example.com/\r\nX:1',
    'https://example.com/\u0085',
  ])('rejects %j', (value) => {
    expect(isAbsoluteUrl(value)).toBe(false)
  })
})
