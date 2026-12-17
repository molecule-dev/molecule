/**
 * Tests for the default provider: its options, its clock, its error type, and
 * bonding it through `@molecule/api-icalendar` against the real bond registry.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  BOND_TYPE,
  generate,
  generateInvite,
  type ICalEvent,
  parse,
  requireProvider,
  setProvider,
} from '@molecule/api-icalendar'

import { ICalendarError, invalidInput } from '../errors.js'
import * as entry from '../index.js'
import { createProvider, provider } from '../provider.js'
import { DEFAULT_PROD_ID } from '../types.js'
import { NOW } from './helpers.js'

const event: ICalEvent = {
  uid: 'event-1@example.com',
  summary: 'Review',
  start: new Date('2026-05-01T14:00:00Z'),
  organizer: { email: 'host@example.com' },
  attendees: [{ email: 'guest@example.org' }],
}

/**
 * Runs a call that must throw an `ICalendarError` and returns that error.
 *
 * @param call - The call.
 * @returns The thrown error.
 */
function thrown(call: () => unknown): ICalendarError {
  try {
    call()
  } catch (error) {
    expect(error).toBeInstanceOf(ICalendarError)
    return error as ICalendarError
  }
  throw new Error('expected the call to throw an ICalendarError')
}

describe('provider', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it("is named 'default' and implements the whole contract", () => {
    expect(provider.name).toBe('default')
    expect(typeof provider.generate).toBe('function')
    expect(typeof provider.generateInvite).toBe('function')
    expect(typeof provider.parse).toBe('function')
  })

  it('is what the package entry point exports, with the factory, error type and default PRODID', () => {
    expect(entry.provider).toBe(provider)
    expect(entry.createProvider).toBe(createProvider)
    expect(entry.ICalendarError).toBe(ICalendarError)
    expect(entry.DEFAULT_PROD_ID).toBe('-//Molecule Dev//api-icalendar-default//EN')
  })

  it('writes the default PRODID', () => {
    expect(provider.generate({ events: [] })).toContain(`\r\nPRODID:${DEFAULT_PROD_ID}\r\n`)
  })

  it('stamps events with the current time by default', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2030-01-02T03:04:05.678Z'))
    expect(provider.generate({ events: [event] })).toContain('\r\nDTSTAMP:20300102T030405Z\r\n')
    vi.setSystemTime(new Date('2031-06-07T08:09:10Z'))
    expect(provider.generateInvite(event)).toContain('\r\nDTSTAMP:20310607T080910Z\r\n')
  })

  it('defaults generateInvite() to REQUEST', () => {
    const fixed = createProvider({ now: () => NOW })
    expect(fixed.generateInvite(event)).toBe(fixed.generateInvite(event, 'REQUEST'))
    expect(fixed.generateInvite(event)).toContain('\r\nMETHOD:REQUEST\r\n')
  })
})

describe('createProvider()', () => {
  it('writes its own PRODID, which a calendar prodId overrides', () => {
    const custom = createProvider({ prodId: '-//Example Inc//Bookings//EN', now: () => NOW })
    expect(custom.generate({ events: [] })).toContain('\r\nPRODID:-//Example Inc//Bookings//EN\r\n')
    expect(custom.generate({ prodId: '-//Other//EN', events: [] })).toContain(
      '\r\nPRODID:-//Other//EN\r\n',
    )
    expect(custom.generateInvite(event)).toContain('\r\nPRODID:-//Example Inc//Bookings//EN\r\n')
  })

  it('reads the clock once per event without a stamp', () => {
    const now = vi.fn(() => NOW)
    const clocked = createProvider({ now })
    clocked.generate({
      events: [
        { ...event, uid: '1@x' },
        { ...event, uid: '2@x', stamp: new Date('2026-01-01T00:00:00Z') },
        { ...event, uid: '3@x' },
      ],
    })
    expect(now).toHaveBeenCalledTimes(2)
  })

  it('writes byte-identical output with a fixed clock', () => {
    const a = createProvider({ now: () => NOW })
    const b = createProvider({ now: () => NOW })
    expect(a.generateInvite(event)).toBe(b.generateInvite(event))
  })

  it('keeps providers independent', () => {
    const a = createProvider({ prodId: '-//A//EN', now: () => NOW })
    const b = createProvider({ prodId: '-//B//EN', now: () => NOW })
    expect(a.generate({ events: [] })).toContain('PRODID:-//A//EN')
    expect(b.generate({ events: [] })).toContain('PRODID:-//B//EN')
    expect(a.parse(b.generate({ events: [] })).prodId).toBe('-//B//EN')
  })

  it.each([
    [{ prodId: '' }, 'prodId'],
    [{ prodId: '   ' }, 'prodId'],
    [{ prodId: 42 }, 'prodId'],
    [{ now: 'now' }, 'now'],
    [{ now: new Date() }, 'now'],
  ])('rejects the options %j', (options, field) => {
    const error = thrown(() => createProvider(options as Parameters<typeof createProvider>[0]))
    expect(error.code).toBe('invalid-input')
    expect(error.field).toBe(field)
  })

  it('accepts no options at all', () => {
    expect(createProvider().name).toBe('default')
  })
})

describe('ICalendarError', () => {
  it('names the field in the message and keeps code and field', () => {
    const error = invalidInput('events[0].uid', 'is empty.')
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('ICalendarError')
    expect(error.message).toBe('events[0].uid: is empty.')
    expect(error.code).toBe('invalid-input')
    expect(error.field).toBe('events[0].uid')
  })

  it('has no field when none is given', () => {
    const error = new ICalendarError('invalid-ics', 'Not an iCalendar file.')
    expect(error.message).toBe('Not an iCalendar file.')
    expect(error.field).toBeUndefined()
  })

  it('is what generate() and parse() throw', () => {
    expect(thrown(() => provider.generate({ events: [{ ...event, uid: '' }] })).code).toBe(
      'invalid-input',
    )
    expect(thrown(() => provider.parse('not a calendar')).code).toBe('invalid-ics')
  })
})

describe('bonded through @molecule/api-icalendar', () => {
  const fixed = createProvider({ now: () => NOW })

  beforeEach(() => {
    unbond(BOND_TYPE)
    setProvider(fixed)
  })

  afterEach(() => {
    unbond(BOND_TYPE)
  })

  it('is the bonded provider', () => {
    expect(requireProvider()).toBe(fixed)
  })

  it('serves generate(), generateInvite() and parse()', () => {
    const feed = generate({ name: 'Team', events: [event] })
    expect(feed).toBe(fixed.generate({ name: 'Team', events: [event] }))
    expect(generateInvite(event, 'CANCEL')).toBe(fixed.generateInvite(event, 'CANCEL'))
    expect(parse(feed)).toStrictEqual({
      prodId: DEFAULT_PROD_ID,
      name: 'Team',
      events: [{ ...event, stamp: NOW }],
    })
  })

  it('passes the default provider through as well', () => {
    unbond(BOND_TYPE)
    setProvider(provider)
    expect(parse(generate({ events: [{ ...event, stamp: NOW }] })).events[0]!.uid).toBe(event.uid)
  })

  it('surfaces the bond ICalendarError to the caller', () => {
    expect(() => generate({ events: [{ ...event, end: event.start }] })).toThrow(ICalendarError)
    expect(() => parse('')).toThrow(/no BEGIN:VCALENDAR/)
  })
})
