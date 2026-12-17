/**
 * Tests for the iCalendar bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as icalendar from '../index.js'
import {
  BOND_TYPE,
  generate,
  generateInvite,
  getProvider,
  hasProvider,
  parse,
  requireProvider,
  setProvider,
} from '../provider.js'
import type { ICalCalendarOptions, ICalendarProvider, ICalEvent } from '../types.js'

const event: ICalEvent = {
  uid: 'event-1@example.com',
  summary: 'Review',
  start: new Date('2026-05-01T14:00:00Z'),
  organizer: { email: 'host@example.com' },
  attendees: [{ email: 'guest@example.org' }],
}

const createMockProvider = (overrides: Partial<ICalendarProvider> = {}): ICalendarProvider => ({
  name: 'mock',
  generate: vi.fn<ICalendarProvider['generate']>().mockReturnValue('BEGIN:VCALENDAR\r\n'),
  generateInvite: vi.fn<ICalendarProvider['generateInvite']>().mockReturnValue('INVITE'),
  parse: vi.fn<ICalendarProvider['parse']>().mockReturnValue({ events: [] }),
  ...overrides,
})

describe('@molecule/api-icalendar provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'icalendar' bond type", () => {
    expect(BOND_TYPE).toBe('icalendar')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  it('declares the bond as expected so validateBonds() names a missing provider', () => {
    expect(() => validateBonds()).toThrow(/icalendar/)
    setProvider(createMockProvider())
    expect(() => validateBonds()).not.toThrow(/icalendar/)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming setProvider and the default bond', () => {
      expect(() => requireProvider()).toThrow(/setProvider\(provider\)/)
      expect(() => requireProvider()).toThrow(/@molecule\/api-icalendar-default/)
    })

    it('keeps the registry error as the cause', () => {
      let thrown: unknown
      try {
        requireProvider()
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect((thrown as Error).cause).toBeInstanceOf(Error)
    })

    it('every convenience function throws', () => {
      expect(() => generate({ events: [] })).toThrow(/icalendar/)
      expect(() => generateInvite(event)).toThrow(/icalendar/)
      expect(() => parse('BEGIN:VCALENDAR')).toThrow(/icalendar/)
    })
  })

  describe('when a provider is bonded', () => {
    it('hasProvider, getProvider and requireProvider return it', () => {
      const provider = createMockProvider()
      setProvider(provider)
      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(provider)
      expect(requireProvider()).toBe(provider)
    })

    it('generate delegates the calendar and returns the provider output', () => {
      const provider = createMockProvider()
      setProvider(provider)
      const calendar: ICalCalendarOptions = { name: 'Team', events: [event] }
      expect(generate(calendar)).toBe('BEGIN:VCALENDAR\r\n')
      expect(provider.generate).toHaveBeenCalledWith(calendar)
    })

    it('generateInvite delegates the event and method', () => {
      const provider = createMockProvider()
      setProvider(provider)
      expect(generateInvite(event, 'CANCEL')).toBe('INVITE')
      expect(provider.generateInvite).toHaveBeenCalledWith(event, 'CANCEL')
    })

    it('generateInvite passes an omitted method through as undefined', () => {
      const provider = createMockProvider()
      setProvider(provider)
      generateInvite(event)
      expect(provider.generateInvite).toHaveBeenCalledWith(event, undefined)
    })

    it('parse delegates the text and returns the parsed calendar', () => {
      const parsed = { prodId: '-//X//Y//EN', events: [event] }
      const provider = createMockProvider({
        parse: vi.fn<ICalendarProvider['parse']>().mockReturnValue(parsed),
      })
      setProvider(provider)
      expect(parse('ICS')).toBe(parsed)
      expect(provider.parse).toHaveBeenCalledWith('ICS')
    })

    it('propagates provider errors unchanged', () => {
      const failure = new Error('invalid event')
      setProvider(
        createMockProvider({
          generate: vi.fn<ICalendarProvider['generate']>().mockImplementation(() => {
            throw failure
          }),
        }),
      )
      expect(() => generate({ events: [event] })).toThrow(failure)
    })

    it('uses the most recently bonded provider', () => {
      setProvider(createMockProvider({ name: 'first' }))
      const second = createMockProvider({ name: 'second' })
      setProvider(second)
      expect(requireProvider().name).toBe('second')
    })
  })

  it('the barrel exports the accessors and convenience functions', () => {
    expect(icalendar.BOND_TYPE).toBe('icalendar')
    for (const name of [
      'setProvider',
      'getProvider',
      'hasProvider',
      'requireProvider',
      'generate',
      'generateInvite',
      'parse',
    ] as const) {
      expect(typeof icalendar[name]).toBe('function')
    }
  })
})
