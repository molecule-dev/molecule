import { describe, expect, it } from 'vitest'

import { formatContentLine, parseContentLine } from '../content-line.js'

describe('parseContentLine', () => {
  it('reads name, parameters and value', () => {
    expect(parseContentLine('DTSTART;TZID=America/New_York:20260501T100000')).toEqual({
      name: 'DTSTART',
      params: { TZID: ['America/New_York'] },
      value: '20260501T100000',
    })
  })

  it('upper-cases property and parameter names', () => {
    expect(parseContentLine('dtstart;value=DATE:20260501')).toEqual({
      name: 'DTSTART',
      params: { VALUE: ['DATE'] },
      value: '20260501',
    })
  })

  it('keeps ; : , inside quoted parameter values', () => {
    const line = parseContentLine(
      'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-TITLE="Café: Main St, Berlin; 2F":geo:52.5,13.4',
    )
    expect(line).toEqual({
      name: 'X-APPLE-STRUCTURED-LOCATION',
      params: { VALUE: ['URI'], 'X-TITLE': ['Café: Main St, Berlin; 2F'] },
      value: 'geo:52.5,13.4',
    })
  })

  it('reads multi-valued and repeated parameters', () => {
    expect(
      parseContentLine('ATTENDEE;MEMBER="mailto:a@x.com","mailto:b@x.com";X=1;X=2:mailto:c@x.com'),
    ).toEqual({
      name: 'ATTENDEE',
      params: { MEMBER: ['mailto:a@x.com', 'mailto:b@x.com'], X: ['1', '2'] },
      value: 'mailto:c@x.com',
    })
  })

  it('decodes RFC 6868 caret escapes in parameter values', () => {
    expect(parseContentLine(`ORGANIZER;CN="Ann ^'Boss^' ^^":mailto:a@x.com`)?.params.CN).toEqual([
      'Ann "Boss" ^',
    ])
  })

  it('keeps colons in the value', () => {
    expect(parseContentLine('URL:https://example.com:8443/a?b=c:d')?.value).toBe(
      'https://example.com:8443/a?b=c:d',
    )
  })

  it('accepts a parameter without a value', () => {
    expect(parseContentLine('X;FLAG:1')).toEqual({ name: 'X', params: { FLAG: [] }, value: '1' })
  })

  it.each(['NO-COLON', ':no-name', 'X;CN="unterminated:mailto:a@x.com', 'X;CN="a"junk:1'])(
    'returns undefined for malformed line %j',
    (line) => {
      expect(parseContentLine(line)).toBeUndefined()
    },
  )
})

describe('formatContentLine', () => {
  it('writes name, parameters and value', () => {
    expect(formatContentLine('DTSTART', '20260501', [['VALUE', 'DATE']])).toBe(
      'DTSTART;VALUE=DATE:20260501',
    )
  })

  it('folds long lines', () => {
    const line = formatContentLine('DESCRIPTION', 'x'.repeat(100))
    expect(line.split('\r\n').map((part) => part.length)).toEqual([75, 38])
  })
})
