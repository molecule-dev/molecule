/**
 * Tests for the time zone helpers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { formatInZone, zonedDayStart, zoneOffsetMinutes } from '../time.js'

describe('time zone helpers', () => {
  it('reads a zone offset at an instant, DST included', () => {
    expect(zoneOffsetMinutes(Date.parse('2026-12-20T12:00:00Z'), 'Europe/Rome')).toBe(60)
    expect(zoneOffsetMinutes(Date.parse('2026-07-20T12:00:00Z'), 'Europe/Rome')).toBe(120)
    expect(zoneOffsetMinutes(Date.parse('2026-12-20T12:00:00Z'), 'America/New_York')).toBe(-300)
    expect(zoneOffsetMinutes(Date.parse('2026-12-20T12:00:00Z'), 'Asia/Kolkata')).toBe(330)
    expect(zoneOffsetMinutes(Date.parse('2026-12-20T12:00:00Z'), 'UTC')).toBe(0)
  })

  it('finds the instant a local day starts, on both sides of a DST change', () => {
    expect(new Date(zonedDayStart('2026-12-20', 'Europe/Rome')).toISOString()).toBe(
      '2026-12-19T23:00:00.000Z',
    )
    expect(new Date(zonedDayStart('2027-03-29', 'Europe/Rome')).toISOString()).toBe(
      '2027-03-28T22:00:00.000Z',
    )
    expect(new Date(zonedDayStart('2026-11-01', 'America/New_York')).toISOString()).toBe(
      '2026-11-01T04:00:00.000Z',
    )
    expect(new Date(zonedDayStart('2026-11-02', 'America/New_York')).toISOString()).toBe(
      '2026-11-02T05:00:00.000Z',
    )
    expect(new Date(zonedDayStart('2026-12-20', 'Pacific/Kiritimati')).toISOString()).toBe(
      '2026-12-19T10:00:00.000Z',
    )
  })

  it('formats an instant in a zone with its offset', () => {
    const instant = Date.parse('2026-12-20T09:30:00Z')
    expect(formatInZone(instant, 'Europe/Rome')).toBe('2026-12-20T10:30:00+01:00')
    expect(formatInZone(instant, 'America/New_York')).toBe('2026-12-20T04:30:00-05:00')
    expect(formatInZone(instant, 'Asia/Kathmandu')).toBe('2026-12-20T15:15:00+05:45')
    expect(formatInZone(instant, 'UTC')).toBe('2026-12-20T09:30:00Z')
    expect(formatInZone(instant + 250, 'UTC')).toBe('2026-12-20T09:30:00.250Z')
  })

  it('round-trips: a formatted start parses back to the same instant', () => {
    const instant = Date.parse('2027-03-28T01:30:00Z')
    for (const zone of [
      'Europe/Rome',
      'America/Los_Angeles',
      'Australia/Lord_Howe',
      'Asia/Tokyo',
    ]) {
      expect(Date.parse(formatInZone(instant, zone))).toBe(instant)
    }
  })
})
