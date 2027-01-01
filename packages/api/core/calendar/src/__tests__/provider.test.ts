vi.mock('@molecule/api-bond', async (importOriginal) => {
  let store: Record<string, unknown> = {}
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    bond: vi.fn((type: string, provider: unknown) => {
      store[type] = provider
    }),
    get: vi.fn((type: string) => store[type]),
    isBonded: vi.fn((type: string) => type in store),
    require: vi.fn((type: string) => {
      if (!(type in store)) throw new Error(`No provider bonded for '${type}'`)
      return store[type]
    }),
    __reset: () => {
      store = {}
    },
  }
})

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((_key: string, _values?: unknown, options?: { defaultValue?: string }) => {
    return options?.defaultValue ?? _key
  }),
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as BondModule from '@molecule/api-bond'

import type * as ProviderModule from '../provider.js'
import type { CalendarProvider, CalendarUserCredentials } from '../types.js'

let setProvider: typeof ProviderModule.setProvider
let getProvider: typeof ProviderModule.getProvider
let hasProvider: typeof ProviderModule.hasProvider
let getOptionalProvider: typeof ProviderModule.getOptionalProvider
let listCalendars: typeof ProviderModule.listCalendars
let listEvents: typeof ProviderModule.listEvents
let createEvent: typeof ProviderModule.createEvent
let updateEvent: typeof ProviderModule.updateEvent
let deleteEvent: typeof ProviderModule.deleteEvent
let findFreeSlots: typeof ProviderModule.findFreeSlots

const credentials: CalendarUserCredentials = {
  accessToken: 'access',
  refreshToken: 'refresh',
}

const createMockProvider = (overrides: Partial<CalendarProvider> = {}): CalendarProvider => ({
  listCalendars: vi.fn().mockResolvedValue({ data: [] }),
  listEvents: vi.fn().mockResolvedValue({ data: [] }),
  createEvent: vi.fn().mockResolvedValue({ data: { summary: 'X', start: '', end: '' } }),
  updateEvent: vi.fn().mockResolvedValue({ data: { summary: 'X', start: '', end: '' } }),
  deleteEvent: vi.fn().mockResolvedValue({ data: undefined }),
  findFreeSlots: vi.fn().mockResolvedValue({ data: { busy: [], freeSlots: [] } }),
  ...overrides,
})

describe('calendar provider', () => {
  beforeEach(async () => {
    vi.resetModules()

    const bondModule = (await import('@molecule/api-bond')) as typeof BondModule & {
      __reset: () => void
    }
    bondModule.__reset()

    const providerModule = await import('../provider.js')
    setProvider = providerModule.setProvider
    getProvider = providerModule.getProvider
    hasProvider = providerModule.hasProvider
    getOptionalProvider = providerModule.getOptionalProvider
    listCalendars = providerModule.listCalendars
    listEvents = providerModule.listEvents
    createEvent = providerModule.createEvent
    updateEvent = providerModule.updateEvent
    deleteEvent = providerModule.deleteEvent
    findFreeSlots = providerModule.findFreeSlots
  })

  describe('setProvider / getProvider / hasProvider', () => {
    it('throws with i18n message when no provider is bonded', () => {
      expect(() => getProvider()).toThrow(
        'Calendar provider not configured. Call setProvider() first.',
      )
    })

    it('bonds and retrieves a provider', () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)

      expect(hasProvider()).toBe(true)
      expect(getProvider()).toBe(mockProvider)
    })

    it('returns null from getOptionalProvider when no provider is bonded', () => {
      expect(getOptionalProvider()).toBeNull()
    })

    it('returns the bonded provider from getOptionalProvider', () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)
      expect(getOptionalProvider()).toBe(mockProvider)
    })
  })

  describe('convenience wrappers', () => {
    it('listCalendars throws when no provider is bonded', async () => {
      await expect(async () => listCalendars(credentials)).rejects.toThrow(
        'Calendar provider not configured. Call setProvider() first.',
      )
    })

    it('listCalendars delegates to bonded provider', async () => {
      const mockProvider = createMockProvider({
        listCalendars: vi.fn().mockResolvedValue({ data: [{ id: 'primary', summary: 'Me' }] }),
      })
      setProvider(mockProvider)

      const result = await listCalendars(credentials)

      expect(mockProvider.listCalendars).toHaveBeenCalledWith(credentials)
      expect(result.data).toEqual([{ id: 'primary', summary: 'Me' }])
    })

    it('listEvents delegates with calendarId + options', async () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)

      const options = { timeMin: 'a', timeMax: 'b', maxResults: 10 }
      await listEvents(credentials, 'primary', options)

      expect(mockProvider.listEvents).toHaveBeenCalledWith(credentials, 'primary', options)
    })

    it('createEvent delegates with payload', async () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)

      const event = { summary: 'Lunch', start: '2026-05-02T12:00:00Z', end: '2026-05-02T13:00:00Z' }
      await createEvent(credentials, 'primary', event)

      expect(mockProvider.createEvent).toHaveBeenCalledWith(credentials, 'primary', event)
    })

    it('updateEvent delegates with id + partial payload', async () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)

      const updates = { summary: 'New Title' }
      await updateEvent(credentials, 'primary', 'evt-1', updates)

      expect(mockProvider.updateEvent).toHaveBeenCalledWith(
        credentials,
        'primary',
        'evt-1',
        updates,
      )
    })

    it('deleteEvent delegates', async () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)

      await deleteEvent(credentials, 'primary', 'evt-1')

      expect(mockProvider.deleteEvent).toHaveBeenCalledWith(credentials, 'primary', 'evt-1')
    })

    it('findFreeSlots delegates with calendar ids + options', async () => {
      const mockProvider = createMockProvider()
      setProvider(mockProvider)

      const options = { timeMin: 'a', timeMax: 'b', durationMinutes: 30 }
      await findFreeSlots(credentials, ['primary', 'work'], options)

      expect(mockProvider.findFreeSlots).toHaveBeenCalledWith(
        credentials,
        ['primary', 'work'],
        options,
      )
    })

    it('converts ISO expiry to epoch ms, persists rotated credentials, and retains existing refresh token', async () => {
      const rotated: CalendarUserCredentials = {
        accessToken: 'access-v2',
        refreshToken: 'refresh-v1',
        expiresAt: Date.parse('2026-05-01T02:00:00.000Z'),
      }
      setProvider(
        createMockProvider({
          listEvents: vi.fn().mockResolvedValue({
            data: [
              {
                id: 'e1',
                summary: 'Standup',
                start: '2026-05-01T09:00:00Z',
                end: '2026-05-01T09:30:00Z',
              },
            ],
            credentials: rotated,
          }),
        }),
      )

      // Stored row holds ISO expires_at + refresh_token from initial OAuth consent.
      const stored = {
        access_token: 'access-v1',
        refresh_token: 'refresh-v1',
        token_expires_at: '2026-05-01T01:00:00.000Z' as string | null,
      }

      // Re-consent omits refreshToken: retain existing refresh_token.
      const reconsentTokens: { accessToken: string; refreshToken?: string; expiresAt?: string } = {
        accessToken: 'access-reconsent',
        expiresAt: '2026-05-01T01:30:00.000Z',
      }
      stored.access_token = reconsentTokens.accessToken
      stored.token_expires_at = reconsentTokens.expiresAt ?? null
      if (reconsentTokens.refreshToken) stored.refresh_token = reconsentTokens.refreshToken
      expect(stored.refresh_token).toBe('refresh-v1')

      // Load CalendarUserCredentials with epoch-ms expiresAt and persist rotated output.
      const loaded: CalendarUserCredentials = {
        accessToken: stored.access_token,
        refreshToken: stored.refresh_token,
        expiresAt: stored.token_expires_at ? Date.parse(stored.token_expires_at) : undefined,
      }
      expect(loaded.expiresAt).toBe(Date.parse('2026-05-01T01:30:00.000Z'))

      const result = await listEvents(loaded, 'primary', {
        timeMin: '2026-05-01T00:00:00Z',
        timeMax: '2026-05-02T00:00:00Z',
      })
      if (result.credentials) {
        stored.access_token = result.credentials.accessToken
        stored.refresh_token = result.credentials.refreshToken
        stored.token_expires_at =
          result.credentials.expiresAt !== undefined
            ? new Date(result.credentials.expiresAt).toISOString()
            : null
      }
      expect(result.data).toHaveLength(1)
      expect(stored).toEqual({
        access_token: 'access-v2',
        refresh_token: 'refresh-v1',
        token_expires_at: '2026-05-01T02:00:00.000Z',
      })
    })

    it('rechecks booking-time availability before createEvent and retains stored refresh token when rotation omits it', async () => {
      const slotStart = '2026-05-02T14:00:00Z'
      const slotEnd = '2026-05-02T14:30:00Z'
      const createEventMock = vi.fn().mockResolvedValue({
        data: { id: 'evt-booked', summary: 'Consult', start: slotStart, end: slotEnd },
        credentials: {
          accessToken: 'access-v3',
          refreshToken: '',
          expiresAt: Date.parse('2026-05-02T16:00:00.000Z'),
        },
      })
      const findFreeSlotsMock = vi
        .fn()
        .mockResolvedValueOnce({
          data: { busy: [], freeSlots: [{ start: slotStart, end: slotEnd }] },
        })
        .mockResolvedValueOnce({
          data: { busy: [{ start: slotStart, end: slotEnd }], freeSlots: [] },
        })

      setProvider(
        createMockProvider({
          findFreeSlots: findFreeSlotsMock,
          createEvent: createEventMock,
        }),
      )

      const stored = {
        accessToken: 'access-v2',
        refreshToken: 'refresh-keep',
        expiresAt: Date.parse('2026-05-02T15:00:00.000Z'),
      }

      const bookIfFree = async () => {
        const availability = await findFreeSlots(stored, ['primary'], {
          timeMin: slotStart,
          timeMax: slotEnd,
          durationMinutes: 30,
        })
        const stillFree = availability.data.freeSlots.some(
          (slot) => slot.start <= slotStart && slot.end >= slotEnd,
        )
        if (!stillFree) {
          throw new Error('slot_unavailable')
        }
        const created = await createEvent(stored, 'primary', {
          summary: 'Consult',
          start: slotStart,
          end: slotEnd,
        })
        if (created.credentials) {
          stored.accessToken = created.credentials.accessToken
          if (created.credentials.refreshToken) {
            stored.refreshToken = created.credentials.refreshToken
          }
          stored.expiresAt = created.credentials.expiresAt ?? stored.expiresAt
        }
        return created.data
      }

      // First booking finds slot free, creates event, and retains existing refreshToken when omitted.
      const booked = await bookIfFree()
      expect(booked.id).toBe('evt-booked')
      expect(createEventMock).toHaveBeenCalledTimes(1)
      expect(stored.accessToken).toBe('access-v3')
      expect(stored.refreshToken).toBe('refresh-keep')

      // Second booking rechecks availability, detects conflict, and refuses without calling createEvent.
      await expect(bookIfFree()).rejects.toThrow('slot_unavailable')
      expect(createEventMock).toHaveBeenCalledTimes(1)
    })
  })
})
