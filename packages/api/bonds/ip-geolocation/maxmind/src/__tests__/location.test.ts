/**
 * Tests for mapping MaxMind records to the core `IpGeoLocation`.
 *
 * @module
 */

import { describe, expect, it } from 'vitest'

import { answerToIpGeoLocation, localizedName, toIpGeoLocation } from '../location.js'

/** A GeoIP2 City record, trimmed to the fields the mapper reads plus a few it ignores. */
const CITY_RECORD = {
  city: {
    confidence: 60,
    geoname_id: 2867714,
    names: { de: 'München', en: 'Munich', ja: 'ミュンヘン' },
  },
  continent: { code: 'EU', geoname_id: 6255148, names: { en: 'Europe' } },
  country: { confidence: 99, geoname_id: 2921044, iso_code: 'DE', names: { en: 'Germany' } },
  location: {
    accuracy_radius: 20,
    latitude: 48.1374,
    longitude: 11.5755,
    time_zone: 'Europe/Berlin',
  },
  postal: { code: '80331', confidence: 20 },
  registered_country: { iso_code: 'DE', names: { en: 'Germany' } },
  subdivisions: [
    { iso_code: 'BY', names: { de: 'Bayern', en: 'Bavaria' } },
    { iso_code: 'UB', names: { en: 'Upper Bavaria' } },
  ],
  traits: {
    autonomous_system_number: 3320,
    autonomous_system_organization: 'Deutsche Telekom AG',
    isp: 'Deutsche Telekom',
    organization: 'Deutsche Telekom AG',
    ip_address: '93.184.216.34',
    network: '93.184.216.0/24',
  },
  maxmind: { queries_remaining: 54321 },
}

describe('toIpGeoLocation', () => {
  it('maps a full City record with English names', () => {
    expect(toIpGeoLocation('93.184.216.34', CITY_RECORD)).toEqual({
      ip: '93.184.216.34',
      country: 'Germany',
      countryCode: 'DE',
      region: 'Bavaria',
      city: 'Munich',
      postalCode: '80331',
      latitude: 48.1374,
      longitude: 11.5755,
      timezone: 'Europe/Berlin',
      asn: 'AS3320',
      org: 'Deutsche Telekom AG',
      isBogon: false,
    })
  })

  it('uses the first preferred locale MaxMind has a name in, then English', () => {
    expect(toIpGeoLocation('93.184.216.34', CITY_RECORD, ['fr', 'DE'])).toMatchObject({
      country: 'Germany',
      region: 'Bayern',
      city: 'München',
    })
    expect(toIpGeoLocation('93.184.216.34', CITY_RECORD, ['zh-CN'])).toMatchObject({
      region: 'Bavaria',
      city: 'Munich',
    })
  })

  it('maps a Country record to the country only', () => {
    expect(
      toIpGeoLocation('8.8.8.8', {
        continent: { code: 'NA', names: { en: 'North America' } },
        country: { iso_code: 'US', names: { en: 'United States' } },
        registered_country: { iso_code: 'US' },
        traits: { ip_address: '8.8.8.8', network: '8.8.8.0/24' },
      }),
    ).toEqual({ ip: '8.8.8.8', country: 'United States', countryCode: 'US', isBogon: false })
  })

  it('falls back to the subdivision ISO code when it has no name', () => {
    expect(
      toIpGeoLocation('8.8.8.8', {
        subdivisions: [{ iso_code: 'CA', names: { fr: 'Californie' } }],
      }),
    ).toEqual({ ip: '8.8.8.8', region: 'CA', isBogon: false })
  })

  it('falls back from the AS organization to the organization, then the ISP', () => {
    expect(
      toIpGeoLocation('8.8.8.8', { traits: { organization: '  ', isp: 'Example ISP' } }),
    ).toEqual({ ip: '8.8.8.8', org: 'Example ISP', isBogon: false })
    expect(
      toIpGeoLocation('8.8.8.8', { traits: { organization: 'Example Org', isp: 'Example ISP' } }),
    ).toMatchObject({ org: 'Example Org' })
  })

  it('never uses the registered or represented country as the location', () => {
    expect(
      toIpGeoLocation('8.8.8.8', {
        registered_country: { iso_code: 'US' },
        represented_country: { iso_code: 'DE', type: 'military' },
      }),
    ).toEqual({ ip: '8.8.8.8', isBogon: false })
  })

  it('reports the canonical address that was looked up, not the record echo', () => {
    expect(toIpGeoLocation('2001:db8::1', { traits: { ip_address: '2001:DB8:0::1' } }).ip).toBe(
      '2001:db8::1',
    )
  })

  it('leaves out malformed fields instead of guessing', () => {
    expect(
      toIpGeoLocation('8.8.8.8', {
        country: { iso_code: 'XX' },
        city: { names: { en: '' } },
        subdivisions: 'BY',
        location: { latitude: 91, longitude: 11.5, time_zone: 'Nowhere/Land' },
        postal: { code: 80331 },
        traits: { autonomous_system_number: 'three', autonomous_system_organization: 7 },
      }),
    ).toEqual({ ip: '8.8.8.8', isBogon: false })
  })

  it('keeps latitude and longitude only as a pair', () => {
    expect(toIpGeoLocation('8.8.8.8', { location: { latitude: 37.751 } })).toEqual({
      ip: '8.8.8.8',
      isBogon: false,
    })
  })

  it('ignores inherited properties of the parsed record', () => {
    const record = JSON.parse('{"__proto__": {"country": {"iso_code": "US"}}}') as Record<
      string,
      unknown
    >

    expect(toIpGeoLocation('8.8.8.8', record)).toEqual({ ip: '8.8.8.8', isBogon: false })
  })
})

describe('localizedName', () => {
  it('returns undefined for a missing or non-object names map', () => {
    expect(localizedName(undefined, ['en'])).toBeUndefined()
    expect(localizedName('Munich', ['en'])).toBeUndefined()
    expect(localizedName(['Munich'], ['en'])).toBeUndefined()
  })

  it('never reads a name off the object prototype', () => {
    expect(localizedName({}, ['constructor', 'toString'])).toBeUndefined()
  })

  it('returns undefined when there is no name in a preferred language or English', () => {
    expect(localizedName({ ja: 'ミュンヘン' }, ['de'])).toBeUndefined()
  })
})

describe('answerToIpGeoLocation', () => {
  it('maps a not-found answer to a public address with no location', () => {
    expect(answerToIpGeoLocation('8.8.8.8', { kind: 'not-found' })).toEqual({
      ip: '8.8.8.8',
      isBogon: false,
    })
  })

  it('maps a reserved answer to a bogon', () => {
    expect(answerToIpGeoLocation('192.88.99.1', { kind: 'reserved' })).toEqual({
      ip: '192.88.99.1',
      isBogon: true,
    })
  })

  it('maps a record with the given locales', () => {
    expect(
      answerToIpGeoLocation('93.184.216.34', { kind: 'record', record: CITY_RECORD }, ['de']),
    ).toMatchObject({ city: 'München', countryCode: 'DE', isBogon: false })
  })
})
