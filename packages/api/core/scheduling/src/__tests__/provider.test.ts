/**
 * Tests for the scheduling bond accessors, against the real `@molecule/api-bond` registry.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { get as bondGet, unbond, validateBonds } from '@molecule/api-bond'

import * as scheduling from '../index.js'
import {
  BOND_TYPE,
  cancelBooking,
  createBooking,
  getAvailableSlots,
  getBooking,
  getProvider,
  hasProvider,
  listEventTypes,
  requireProvider,
  rescheduleBooking,
  setProvider,
} from '../provider.js'
import type {
  AvailabilitySlot,
  CreateBookingInput,
  SchedulingBooking,
  SchedulingEventType,
  SchedulingProvider,
} from '../types.js'

const eventType: SchedulingEventType = {
  id: '42',
  slug: 'intro-call',
  title: 'Intro call',
  lengthMinutes: 30,
  hidden: false,
  bookingUrl: 'https://cal.com/ada/intro-call',
}

const slot: AvailabilitySlot = {
  start: '2026-12-20T09:00:00.000+01:00',
  end: '2026-12-20T09:30:00.000+01:00',
}

const booking: SchedulingBooking = {
  id: '9001',
  uid: 'bk_7Yt2s9QfZx',
  title: 'Intro call between Ada Lovelace and Grace Hopper',
  status: 'accepted',
  start: '2026-12-20T08:00:00.000Z',
  end: '2026-12-20T08:30:00.000Z',
  eventTypeId: '42',
  meetingUrl: 'https://app.cal.com/video/bk_7Yt2s9QfZx',
  attendees: [{ name: 'Grace Hopper', email: 'grace@example.com', timeZone: 'Europe/Rome' }],
  metadata: { orderId: 'ord_123' },
}

const createMockProvider = (overrides: Partial<SchedulingProvider> = {}): SchedulingProvider => ({
  name: 'mock',
  listEventTypes: vi.fn<SchedulingProvider['listEventTypes']>().mockResolvedValue([eventType]),
  getAvailableSlots: vi.fn<SchedulingProvider['getAvailableSlots']>().mockResolvedValue([slot]),
  createBooking: vi.fn<SchedulingProvider['createBooking']>().mockResolvedValue(booking),
  getBooking: vi.fn<SchedulingProvider['getBooking']>().mockResolvedValue(booking),
  rescheduleBooking: vi.fn<SchedulingProvider['rescheduleBooking']>().mockResolvedValue({
    ...booking,
    uid: 'bk_new',
  }),
  cancelBooking: vi.fn<SchedulingProvider['cancelBooking']>().mockResolvedValue(undefined),
  ...overrides,
})

describe('@molecule/api-scheduling provider accessors', () => {
  beforeEach(() => {
    unbond(BOND_TYPE)
  })

  it("registers providers under the 'scheduling' bond type", () => {
    expect(BOND_TYPE).toBe('scheduling')
    const provider = createMockProvider()
    setProvider(provider)
    expect(bondGet(BOND_TYPE)).toBe(provider)
  })

  describe('when no provider is bonded', () => {
    it('hasProvider returns false', () => {
      expect(hasProvider()).toBe(false)
    })

    it('getProvider returns undefined instead of throwing', () => {
      expect(getProvider()).toBeUndefined()
    })

    it('requireProvider throws an error naming the scheduling bond', () => {
      expect(() => requireProvider()).toThrow(/scheduling/)
    })

    it('every convenience function rejects instead of resolving a fake result', async () => {
      await expect(listEventTypes()).rejects.toThrow(/scheduling/)
      await expect(
        getAvailableSlots({ eventTypeId: 42, start: '2026-12-20', end: '2026-12-21' }),
      ).rejects.toThrow(/scheduling/)
      await expect(
        createBooking({
          eventTypeId: 42,
          start: slot.start,
          attendee: { name: 'Grace', email: 'grace@example.com', timeZone: 'UTC' },
        }),
      ).rejects.toThrow(/scheduling/)
      await expect(getBooking('bk_1')).rejects.toThrow(/scheduling/)
      await expect(rescheduleBooking('bk_1', { start: slot.start })).rejects.toThrow(/scheduling/)
      await expect(cancelBooking('bk_1')).rejects.toThrow(/scheduling/)
    })

    it('validateBonds reports the missing scheduling bond at startup', () => {
      expect(() => validateBonds()).toThrow(/Missing required bond providers: .*scheduling/)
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

    it('satisfies validateBonds', () => {
      setProvider(createMockProvider())
      expect(() => validateBonds()).not.toThrow()
    })

    it('replaces the previous provider when bonded again', () => {
      const first = createMockProvider()
      const second = createMockProvider({ name: 'second' })
      setProvider(first)
      setProvider(second)

      expect(requireProvider()).toBe(second)
      expect(requireProvider().name).toBe('second')
    })

    it('listEventTypes returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(listEventTypes()).resolves.toEqual([eventType])
      expect(provider.listEventTypes).toHaveBeenCalledTimes(1)
      expect(provider.listEventTypes).toHaveBeenCalledWith()
    })

    it('getAvailableSlots passes the params unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const params = {
        eventTypeId: '42',
        start: '2026-12-20',
        end: '2026-12-21T18:00:00Z',
        timeZone: 'Europe/Rome',
      }

      await expect(getAvailableSlots(params)).resolves.toEqual([slot])
      expect(provider.getAvailableSlots).toHaveBeenCalledWith(params)
    })

    it('getAvailableSlots resolves an empty list when nothing is free', async () => {
      setProvider(
        createMockProvider({
          getAvailableSlots: vi.fn<SchedulingProvider['getAvailableSlots']>().mockResolvedValue([]),
        }),
      )

      await expect(
        getAvailableSlots({ eventTypeId: 42, start: '2026-12-20', end: '2026-12-20' }),
      ).resolves.toEqual([])
    })

    it('createBooking passes the input unchanged and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)
      const input: CreateBookingInput = {
        eventTypeId: 42,
        start: slot.start,
        attendee: {
          name: 'Grace Hopper',
          email: 'grace@example.com',
          timeZone: 'Europe/Rome',
          language: 'it',
          phoneNumber: '+390612345678',
        },
        guests: ['ada@example.com'],
        location: 'cal-video',
        metadata: { orderId: 'ord_123' },
      }

      await expect(createBooking(input)).resolves.toBe(booking)
      expect(provider.createBooking).toHaveBeenCalledTimes(1)
      expect(provider.createBooking).toHaveBeenCalledWith(input)
    })

    it('getBooking passes the uid and returns the provider result', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(getBooking('bk_7Yt2s9QfZx')).resolves.toBe(booking)
      expect(provider.getBooking).toHaveBeenCalledWith('bk_7Yt2s9QfZx')
    })

    it('getBooking resolves null for an unknown uid', async () => {
      setProvider(
        createMockProvider({
          getBooking: vi.fn<SchedulingProvider['getBooking']>().mockResolvedValue(null),
        }),
      )

      await expect(getBooking('bk_missing')).resolves.toBeNull()
    })

    it('rescheduleBooking passes the uid and params and returns the NEW booking', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      const moved = await rescheduleBooking('bk_7Yt2s9QfZx', {
        start: '2026-12-21T09:00:00Z',
        reason: 'Conflict at work',
      })

      expect(moved.uid).toBe('bk_new')
      expect(provider.rescheduleBooking).toHaveBeenCalledWith('bk_7Yt2s9QfZx', {
        start: '2026-12-21T09:00:00Z',
        reason: 'Conflict at work',
      })
    })

    it('cancelBooking passes the uid and reason and resolves undefined', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await expect(cancelBooking('bk_7Yt2s9QfZx', 'No longer needed')).resolves.toBeUndefined()
      expect(provider.cancelBooking).toHaveBeenCalledWith('bk_7Yt2s9QfZx', 'No longer needed')
    })

    it('cancelBooking forwards an absent reason as undefined', async () => {
      const provider = createMockProvider()
      setProvider(provider)

      await cancelBooking('bk_7Yt2s9QfZx')
      expect(provider.cancelBooking).toHaveBeenCalledWith('bk_7Yt2s9QfZx', undefined)
    })

    it('propagates a provider error instead of resolving', async () => {
      const slotTaken = new Error('slot no longer available')
      setProvider(
        createMockProvider({
          createBooking: vi.fn<SchedulingProvider['createBooking']>().mockRejectedValue(slotTaken),
        }),
      )

      await expect(
        createBooking({
          eventTypeId: 42,
          start: slot.start,
          attendee: { name: 'Grace', email: 'grace@example.com', timeZone: 'UTC' },
        }),
      ).rejects.toBe(slotTaken)
    })
  })
})

describe('@molecule/api-scheduling barrel', () => {
  it('exports exactly the documented runtime surface', () => {
    expect(Object.keys(scheduling).sort()).toEqual([
      'BOND_TYPE',
      'cancelBooking',
      'createBooking',
      'getAvailableSlots',
      'getBooking',
      'getProvider',
      'hasProvider',
      'listEventTypes',
      'requireProvider',
      'rescheduleBooking',
      'setProvider',
    ])
  })
})
