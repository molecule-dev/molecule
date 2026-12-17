import { describe, expect, it } from 'vitest'

import { isKnownTimezone, offsetInZone } from '../datetime.js'
import { resolveZoneName } from '../timezones.js'
import { WINDOWS_ZONES } from '../windows-zones.js'

describe('resolveZoneName', () => {
  it.each(['UTC', 'utc', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Z', 'Zulu', 'Etc/Universal', ' UTC '])(
    'resolves the UTC alias %j to UTC',
    (name) => {
      expect(resolveZoneName(name)).toEqual({ kind: 'utc' })
    },
  )

  it('resolves IANA names and restores their letter case', () => {
    expect(resolveZoneName('America/New_York')).toEqual({ kind: 'iana', tz: 'America/New_York' })
    expect(resolveZoneName('america/new_york')).toEqual({ kind: 'iana', tz: 'America/New_York' })
    expect(resolveZoneName('Europe/London')).toEqual({ kind: 'iana', tz: 'Europe/London' })
  })

  it.each([
    ['/mozilla.org/20070129_1/America/New_York', 'America/New_York'],
    ['/freeassociation.sourceforge.net/Tzfile/Europe/London', 'Europe/London'],
    ['/citadel.org/20190914_1/America/Argentina/Buenos_Aires', 'America/Argentina/Buenos_Aires'],
  ])('resolves the global id %j through its IANA tail', (name, tz) => {
    expect(resolveZoneName(name)).toEqual({ kind: 'iana', tz })
  })

  it.each([
    ['Pacific Standard Time', 'America/Los_Angeles'],
    ['W. Europe Standard Time', 'Europe/Berlin'],
    ['eastern standard time', 'America/New_York'],
    ['GMT Standard Time', 'Europe/London'],
  ])('resolves the Windows id %j', (name, tz) => {
    expect(resolveZoneName(name)).toEqual({ kind: 'iana', tz })
  })

  it.each([
    'Customized Time Zone',
    '',
    '   ',
    'Mars/Olympus_Mons',
    '(UTC-05:00) Eastern Time (US & Canada)',
  ])('returns undefined for %j', (name) => {
    expect(resolveZoneName(name)).toBeUndefined()
  })
})

describe('WINDOWS_ZONES', () => {
  it('maps every Windows id to a zone this runtime knows', () => {
    const unknown = Object.entries(WINDOWS_ZONES).filter(([, iana]) => !isKnownTimezone(iana))
    expect(unknown).toEqual([])
    expect(Object.keys(WINDOWS_ZONES).length).toBeGreaterThan(130)
  })

  it.each([
    ['Tokyo Standard Time', 9 * 3600],
    ['India Standard Time', 5.5 * 3600],
    ['Nepal Standard Time', 5.75 * 3600],
    ['Chatham Islands Standard Time', 13.75 * 3600],
    ['Dateline Standard Time', -12 * 3600],
    ['UTC+13', 13 * 3600],
    ['Hawaiian Standard Time', -10 * 3600],
  ])('maps %j to a zone with the right January offset', (windows, offset) => {
    expect(offsetInZone(Date.UTC(2026, 0, 15), WINDOWS_ZONES[windows]!)).toBe(offset)
  })
})
