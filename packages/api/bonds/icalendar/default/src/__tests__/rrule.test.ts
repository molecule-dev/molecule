import { describe, expect, it } from 'vitest'

import { ICalendarError } from '../errors.js'
import { validateRRule } from '../rrule.js'

describe('validateRRule', () => {
  it.each([
    ['FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10', 'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=10'],
    ['RRULE:FREQ=DAILY', 'FREQ=DAILY'],
    ['freq=monthly;byday=-1fr;interval=2', 'FREQ=MONTHLY;BYDAY=-1FR;INTERVAL=2'],
    [' FREQ=YEARLY;BYMONTH=3;BYDAY=2SU ', 'FREQ=YEARLY;BYMONTH=3;BYDAY=2SU'],
    [
      'FREQ=MONTHLY;BYMONTHDAY=-1,15;BYSETPOS=1;WKST=MO',
      'FREQ=MONTHLY;BYMONTHDAY=-1,15;BYSETPOS=1;WKST=MO',
    ],
    [
      'FREQ=YEARLY;BYWEEKNO=20,-1;BYYEARDAY=100,-366',
      'FREQ=YEARLY;BYWEEKNO=20,-1;BYYEARDAY=100,-366',
    ],
    [
      'FREQ=HOURLY;BYHOUR=9,17;BYMINUTE=0,30;BYSECOND=0',
      'FREQ=HOURLY;BYHOUR=9,17;BYMINUTE=0,30;BYSECOND=0',
    ],
  ])('normalizes %j', (input, value) => {
    expect(validateRRule(input, 'rrule').value).toBe(value)
  })

  it('returns UNTIL in each of its three forms', () => {
    expect(validateRRule('FREQ=DAILY;UNTIL=20261231', 'r').until).toBe('20261231')
    expect(validateRRule('FREQ=DAILY;UNTIL=20261231T235959', 'r').until).toBe('20261231T235959')
    expect(validateRRule('FREQ=DAILY;UNTIL=20261231t235959z', 'r').until).toBe('20261231T235959Z')
    expect(validateRRule('FREQ=DAILY', 'r').until).toBeUndefined()
  })

  it.each([
    [
      'injected property',
      'FREQ=DAILY\r\nATTENDEE:mailto:evil@example.com',
      /line break or control/,
    ],
    ['injected LF', 'FREQ=DAILY\nX:1', /line break or control/],
    ['missing FREQ', 'COUNT=3', /needs FREQ/],
    ['unknown part', 'FREQ=DAILY;FOO=BAR', /unknown or malformed/],
    ['bare word', 'FREQ=DAILY;EVIL', /unknown or malformed/],
    ['bad FREQ', 'FREQ=FORTNIGHTLY', /invalid FREQ/],
    ['bad BYDAY', 'FREQ=WEEKLY;BYDAY=XX', /invalid BYDAY/],
    ['bad BYMONTH', 'FREQ=YEARLY;BYMONTH=13', /invalid BYMONTH/],
    ['zero COUNT', 'FREQ=DAILY;COUNT=0', /invalid COUNT/],
    ['bad UNTIL', 'FREQ=DAILY;UNTIL=2026-12-31', /invalid UNTIL/],
    [
      'UNTIL on no real date',
      'FREQ=DAILY;UNTIL=20260230',
      /invalid UNTIL value "20260230": no such date/,
    ],
    ['UNTIL month 13', 'FREQ=DAILY;UNTIL=20261301T000000Z', /no such date or time/],
    ['UNTIL at hour 24', 'FREQ=DAILY;UNTIL=20261231T240000Z', /no such date or time/],
    ['repeated part', 'FREQ=DAILY;FREQ=WEEKLY', /repeats FREQ/],
    ['UNTIL and COUNT', 'FREQ=DAILY;UNTIL=20261231;COUNT=3', /both UNTIL and COUNT/],
    ['empty', '   ', /is empty/],
    ['colon smuggling', 'FREQ=DAILY;X-NAME=A:B', /unknown or malformed/],
  ])('rejects %s', (_label, input, message) => {
    let thrown: unknown
    try {
      validateRRule(input, 'events[0].rrule')
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ICalendarError)
    expect((thrown as ICalendarError).field).toBe('events[0].rrule')
    expect((thrown as Error).message).toMatch(message)
  })

  it('rejects a non-string', () => {
    expect(() => validateRRule(42 as unknown as string, 'rrule')).toThrow(/must be a string/)
  })
})
