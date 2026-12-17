/**
 * Tests for the shared location field normalizers.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import {
  countryNameFromCode,
  normalizeCoordinate,
  normalizeCountryCode,
  normalizeGeoFields,
  normalizeTimeZone,
} from '../fields.js'

describe('normalizeCountryCode', () => {
  it.each([
    ['US', 'US'],
    ['us', 'US'],
    [' de ', 'DE'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeCountryCode(input)).toBe(expected)
  })

  it.each(['XX', 'ZZ', 'T1', 'USA', 'U', '', '1A', 42, undefined])('rejects %j', (input) => {
    expect(normalizeCountryCode(input)).toBeUndefined()
  })
})

describe('countryNameFromCode', () => {
  it('returns the English country name', () => {
    expect(countryNameFromCode('US')).toBe('United States')
    expect(countryNameFromCode('de')).toBe('Germany')
  })

  it('returns undefined for unknown, placeholder and malformed codes', () => {
    expect(countryNameFromCode('QQ')).toBeUndefined()
    expect(countryNameFromCode('ZZ')).toBeUndefined()
    expect(countryNameFromCode('XX')).toBeUndefined()
    expect(countryNameFromCode('United States')).toBeUndefined()
  })
})

describe('normalizeTimeZone', () => {
  it('accepts IANA identifiers and fixes their casing', () => {
    expect(normalizeTimeZone('America/Los_Angeles')).toBe('America/Los_Angeles')
    expect(normalizeTimeZone(' america/new_york ')).toBe('America/New_York')
    expect(normalizeTimeZone('UTC')).toBe('UTC')
  })

  it('rejects identifiers the runtime would throw a RangeError for', () => {
    expect(normalizeTimeZone('Mars/Olympus_Mons')).toBeUndefined()
    expect(normalizeTimeZone('')).toBeUndefined()
    expect(normalizeTimeZone('x'.repeat(65))).toBeUndefined()
    expect(normalizeTimeZone(3)).toBeUndefined()
  })

  it('returns only values Intl.DateTimeFormat accepts', () => {
    const zone = normalizeTimeZone('europe/berlin')
    expect(() => new Intl.DateTimeFormat('en-US', { timeZone: zone })).not.toThrow()
  })
})

describe('normalizeCoordinate', () => {
  it.each([
    ['37.4056', 90, 37.4056],
    ['-122.0775', 180, -122.0775],
    ['+12', 90, 12],
    [0, 90, 0],
    [-90, 90, -90],
    [180, 180, 180],
  ] as const)('parses %j (limit %d) as %d', (input, limit, expected) => {
    expect(normalizeCoordinate(input, limit)).toBe(expected)
  })

  it.each([
    ['', 90],
    ['abc', 90],
    ['0x10', 90],
    ['1e2', 180],
    ['91', 90],
    [-180.5, 180],
    [Number.NaN, 90],
    [Number.POSITIVE_INFINITY, 180],
    [undefined, 90],
  ] as const)('rejects %j (limit %d)', (input, limit) => {
    expect(normalizeCoordinate(input, limit)).toBeUndefined()
  })
})

describe('normalizeGeoFields', () => {
  it('validates every field and derives the country name', () => {
    expect(
      normalizeGeoFields({
        countryCode: 'us',
        region: ' California ',
        city: 'Mountain View',
        postalCode: '94043',
        latitude: '37.4056',
        longitude: -122.0775,
        timezone: 'America/Los_Angeles',
        asn: '15169',
        org: 'Google LLC',
      }),
    ).toEqual({
      country: 'United States',
      countryCode: 'US',
      region: 'California',
      city: 'Mountain View',
      postalCode: '94043',
      latitude: 37.4056,
      longitude: -122.0775,
      timezone: 'America/Los_Angeles',
      asn: 'AS15169',
      org: 'Google LLC',
    })
  })

  it.each([
    [15169, 'AS15169'],
    ['as15169', 'AS15169'],
    ['AS15169', 'AS15169'],
  ])('normalizes the ASN %j to %j', (asn, expected) => {
    expect(normalizeGeoFields({ asn }).asn).toBe(expected)
  })

  it('leaves out every field that fails its check instead of guessing', () => {
    expect(
      normalizeGeoFields({
        countryCode: 'XX',
        region: '',
        city: '   ',
        postalCode: 'p'.repeat(201),
        latitude: 'north',
        longitude: '10',
        timezone: 'Nowhere/Land',
        asn: 'Google',
        org: 42,
      }),
    ).toEqual({})
  })

  it('keeps latitude and longitude only as a pair', () => {
    expect(normalizeGeoFields({ latitude: '10', longitude: '200' })).toEqual({})
    expect(normalizeGeoFields({ latitude: '10' })).toEqual({})
    expect(normalizeGeoFields({ latitude: '10', longitude: '20' })).toEqual({
      latitude: 10,
      longitude: 20,
    })
  })
})
